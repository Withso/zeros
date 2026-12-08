import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withSystemTx } from "../db.js";

/** A dead process stops counting this long after its last renewal, by the database clock. */
export const PROCESS_LEASE_TTL_MS = 45_000;
/** Three renewals per TTL: a process survives two missed renewals before its connections stop counting. */
export const PROCESS_LEASE_RENEW_MS = 15_000;
/** How long a dead row stays before another process deletes it and clears what it held (housekeeping only: readers
 * already stopped counting it at expiry). */
export const PROCESS_LEASE_SWEEP_GRACE_MS = 60_000;

/** SQL: the process lease named by `column` is live by the database clock. Readers combine it with the holder's own
 * columns; a lease that lapsed counts as dead even before any sweep. */
export const processLeaseLive = (column: string) =>
  `EXISTS (SELECT 1 FROM cloud_control_plane_leases l WHERE l.process_id=${column} AND l.expires_at>clock_timestamp())`;

/** A table whose rows a process holds: `process` names the holding process, `key` the connection within it, `clear`
 * the assignments that end the hold. */
export type ProcessLeaseHolder = { table: string; process: string; key: string; clear: string };
export const DEVICE_PRESENCE_HOLDER: ProcessLeaseHolder = { table: "local_command_devices", process: "presence_process_id",
  key: "presence_stream_id", clear: "presence_process_id=NULL,presence_stream_id=NULL" };

type Options = { ttlMs?: number; renewMs?: number; graceMs?: number; now?: () => number; logger?: Pick<Console, "warn"> };

/**
 * This process's lease: connections it holds in memory stay live without per-connection writes while it renews one
 * row. Only changes are persisted (a hold's start and end by its owner, a dead process's holds by a sweep).
 *
 * Takeover is decided by the row, never by a process's own clock: renewal requires `expires_at > now()` and a sweep
 * deletes only rows past `expires_at + grace`. Both lock the row, and the loser re-reads it, so a process paused past
 * its TTL can never renew a row another process swept, and a sweep can never delete a row that was renewed. A process
 * that finds its lease gone (or cannot renew it within its TTL) calls every hold's `onLost` and starts a new lease.
 */
export class ProcessLease {
  private id: string | null = null;
  /** Local time just before the last renewal that succeeded: the database set expires_at at or after it. */
  private renewedAt = 0;
  private readonly holds = new Map<string, () => void>();
  private readonly orphans = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | undefined;
  private starting: Promise<string> | undefined;
  private readonly ttlMs: number; private readonly renewMs: number; private readonly graceMs: number;
  private readonly now: () => number;

  constructor(private readonly pool: pg.Pool, private readonly holders: readonly ProcessLeaseHolder[], private readonly options: Options = {}) {
    this.ttlMs = options.ttlMs ?? PROCESS_LEASE_TTL_MS; this.renewMs = options.renewMs ?? PROCESS_LEASE_RENEW_MS;
    this.graceMs = options.graceMs ?? PROCESS_LEASE_SWEEP_GRACE_MS; this.now = options.now ?? (() => performance.now());
  }

  /** The current lease id, renewed or started as needed. */
  async acquire(): Promise<string> {
    if (this.id && this.now() - this.renewedAt < this.ttlMs - this.renewMs) return this.id;
    if (this.id) { await this.tick(); if (this.id) return this.id; }
    this.starting ??= this.start().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  /** Keeps the lease renewed while `key` is held. `onLost` runs at most once if the lease lapses first, or at once when
   * `processId` is no longer the current lease. Returns the release. */
  hold(processId: string, key: string, onLost: () => void): () => void {
    if (processId !== this.id) { onLost(); return () => {}; }
    this.holds.set(key, onLost); this.schedule();
    return () => { if (this.holds.get(key) === onLost) this.holds.delete(key); };
  }

  /** A hold whose owner could not clear it (its close failed): the next renewal clears it. */
  orphan(key: string): void {
    if (this.orphans.size < 10_000) this.orphans.add(key);
    this.schedule();
  }

  /** One renewal and sweep; tests drive it directly. */
  tick(): Promise<void> {
    this.ticking ??= this.renew().finally(() => { this.ticking = undefined; if (!this.holds.size && !this.orphans.size) this.stop(); });
    return this.ticking;
  }

  /** Stops renewing. The row expires on its own, so a process that exits without this call is treated the same. */
  close(): void { this.stop(); this.holds.clear(); this.orphans.clear(); }

  get current(): string | null { return this.id; }

  private async start(): Promise<string> {
    const id = randomUUID(), started = this.now();
    await withSystemTx(this.pool, tx => tx.query(
      "INSERT INTO cloud_control_plane_leases(process_id,expires_at) VALUES($1,clock_timestamp()+$2*interval '1 millisecond')", [id, this.ttlMs]));
    this.id = id; this.renewedAt = started;
    return id;
  }

  private async renew(): Promise<void> {
    const id = this.id, started = this.now(), orphans = [...this.orphans];
    this.orphans.clear();
    const clears = this.holders.map((holder, index) => `c${index} AS (UPDATE ${holder.table} SET ${holder.clear}
      WHERE ${holder.process} IN (SELECT process_id FROM dead) OR (${holder.process}=$1 AND ${holder.key}=ANY($4::uuid[])) RETURNING 1)`);
    try {
      const { rows } = await withSystemTx(this.pool, tx => tx.query<{ renewed: boolean }>(`WITH
        renewed AS (UPDATE cloud_control_plane_leases SET expires_at=clock_timestamp()+$2*interval '1 millisecond'
          WHERE process_id=$1 AND expires_at>clock_timestamp() RETURNING process_id),
        dead AS (DELETE FROM cloud_control_plane_leases WHERE expires_at<clock_timestamp()-$3*interval '1 millisecond'
          AND process_id IS DISTINCT FROM $1 RETURNING process_id)${clears.map(value => `,\n${value}`).join("")}
        SELECT EXISTS (SELECT 1 FROM renewed) AS renewed`, [id, this.ttlMs, this.graceMs, orphans]));
      if (id && id === this.id) {
        if (rows[0]?.renewed) this.renewedAt = started;
        else this.lost();
      }
    } catch (error) {
      for (const key of orphans) this.orphan(key);
      this.options.logger?.warn(`[process-lease] renewal failed: ${error instanceof Error ? error.message : String(error)}`);
      if (id && id === this.id && this.now() - this.renewedAt >= this.ttlMs) this.lost();
    }
  }

  private lost(): void {
    this.id = null;
    const holds = [...this.holds.values()]; this.holds.clear();
    for (const onLost of holds) { try { onLost(); } catch { /* a hold's own cleanup must not stop the others */ } }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.renewMs);
    this.timer.unref?.();
  }

  private stop(): void { clearInterval(this.timer); this.timer = undefined; }
}
