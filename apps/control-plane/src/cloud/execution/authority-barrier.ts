import type pg from "pg";
import { withSystemTx } from "../../db.js";
import { hashCloudV2Token } from "../tokens.js";

/** R2 (message-authority-v1). One barrier per control-plane instance replaces every per-context renewal.
 * A worker pull starts a scan when the last attempt started at least this long ago. */
export const AUTHORITY_BARRIER_MS = 5_000;
/** Running work outlives the last fresh barrier by at most this much (owner decision, 2026-11-14). */
export const AUTHORITY_RUNNING_CUTOFF_MS = 600_000;
/** A context is rewritten only when the barrier moves its expiry later by at least this much (≈ one row write a minute).
 * Measured against the capped target: before a near re-check the target stays put and the row is not rewritten. */
const EXTEND_GAIN_MS = 60_000;
/** Maintenance re-admits at the re-check; contexts outlive it by this much so a timely re-check never expires them. */
export const AUTHORITY_RECHECK_GRACE_MS = 60_000;

/** A refused credential is answered without a read this long after it was last seen. */
const REFUSED_MS = 60_000;
const MAX_REFUSED = 1_024;

export type AuthorityBootState = {
  workspaceId: string; bootId: string; sequence: bigint; acked: bigint;
  /** Proof is fresh: every revocation up to `sequence` is acknowledged and no re-evaluation is due. */
  fresh: boolean;
  /** Monotonic time since the barrier read this proof came from began. */
  ageMs: number;
  /** Context horizon left for this boot, never past what its active context rows have persisted. */
  untilMs: number;
};
type Entry = Omit<AuthorityBootState, "ageMs" | "untilMs"> & { tokenHash: Buffer;
  /** Monotonic start of the barrier read the proof came from, and the horizon it found, relative to that start. */
  observedAt: number; horizonMs: number };
// Deadlines are read relative to the database clock (milliseconds left), so the app's wall clock never enters them.
type Row = { workspace_id: string; boot_id: string; worker_token_hash: Buffer; sequence: string; acked: string;
  recheck_ms: number | null; persisted_ms: number | null; cutoff: boolean };

const BOOTS = `FROM cloud_v2_execution_boots b
  JOIN cloud_v2_workspaces w ON w.id=b.workspace_id AND w.worker_boot_id=b.boot_id AND w.worker_token_hash=b.worker_token_hash
    AND w.state IN ('creating','starting','running') AND w.execution_mode='active'
  WHERE b.authority_mode='message-authority-v1' AND b.replaced_by IS NULL`;
const SEQUENCE = (boot: string) => `coalesce((SELECT max(e.id) FROM cloud_v2_authority_events e WHERE e.workspace_id=${boot}.workspace_id),0)`;
const RECHECK = (boot: string) => `(SELECT min(r.at) FROM cloud_v2_authority_rechecks r WHERE r.workspace_id=${boot}.workspace_id)`;
const MS_LEFT = (at: string) => `extract(epoch FROM (${at}-clock_timestamp()))*1000`;

/** In-memory freshness for every live R2 boot, refreshed by one transaction per scan. There is no timer: worker pulls
 * start scans, so an instance no worker pulls from never reads. Scan eligibility and proof age use a monotonic clock. */
export class AuthorityBarrier {
  private readonly boots = new Map<string, Entry>();
  /** Credentials found not current (permanent: a replaced boot cannot return and a rotated token never recurs) slide
   * while they keep arriving; current credentials without an R2 boot are held for REFUSED_MS from their check. */
  private readonly refused = new Map<string, { until: number; sliding: boolean }>();
  private scanning: Promise<void> | undefined;
  /** The in-flight credential check and its scan: misses the gate refuses wait for it and read the map again. */
  private admitting: Promise<void> | undefined;
  private scanIndex = 0;
  private started = 0;
  private attemptedAt = -Infinity;
  private checkedAt = -Infinity;
  private closed = false;
  constructor(private readonly pool: pg.Pool, private readonly clock: () => number = () => performance.now(),
    private readonly logger?: Pick<Console, "warn">) {}

  /** The number of scans started so far: `after(mark)` waits for one that starts later. */
  mark(): number { return this.started; }

  has(token: string, bootId: string): boolean { return this.boots.has(this.key(token, bootId)); }

  /** For a known boot: scans when the last attempt started at least AUTHORITY_BARRIER_MS ago, and every pull arriving
   * meanwhile shares that scan. A failed scan keeps the previous snapshot and its true age; the next attempt still
   * waits the full interval. */
  refresh(): Promise<void> {
    if (this.scanning) return this.scanning;
    if (this.closed || this.clock() - this.attemptedAt < AUTHORITY_BARRIER_MS) return Promise.resolve();
    return this.start();
  }

  /** Waits for a scan that started after `mark`, starting one when none has: a pull that tracks a new context is
   * answered only after a scan has extended that context's row. */
  async after(mark: number): Promise<void> {
    while (!this.closed) {
      if (!this.scanning) this.start();
      const index = this.scanIndex;
      await this.scanning;
      if (index > mark) return;
    }
  }

  /** A pull from a boot this barrier does not know. One indexed credential check per AUTHORITY_BARRIER_MS for the
   * whole instance, never a scan for credentials that are not a workspace's current ones; only current credentials
   * scan, so the first pull after a restart is answered at once. */
  async admit(token: string, bootId: string, mark: number): Promise<boolean> {
    const key = this.key(token, bootId), now = this.clock(), refused = this.refused.get(key);
    if (refused && refused.until > now) {
      if (refused.sliding) this.refuse(key, true);
      return false;
    }
    if (now - this.checkedAt < AUTHORITY_BARRIER_MS) {
      await this.admitting;
      return this.boots.has(key);
    }
    this.checkedAt = now;
    let admitted = false;
    const admitting = (async () => {
      const current = await this.credentialsCurrent(hashCloudV2Token(token), bootId).catch(error => {
        this.logger?.warn(`[cloud-v2] authority credential check failed (${(error as { code?: string }).code ?? "error"})`);
        return undefined;
      });
      if (current === undefined) return;
      if (!current) { this.refuse(key, true); return; }
      await this.after(mark);
      admitted = this.boots.has(key);
      if (!admitted) this.refuse(key, false);
    })();
    this.admitting = admitting;
    try { await admitting; } finally { if (this.admitting === admitting) this.admitting = undefined; }
    return admitted;
  }

  private async credentialsCurrent(tokenHash: Buffer, bootId: string): Promise<boolean> {
    return (await withSystemTx(this.pool, tx => tx.query<{ current: boolean }>(
      "SELECT EXISTS(SELECT 1 FROM cloud_v2_workspaces WHERE worker_token_hash=$1 AND worker_boot_id=$2::uuid) AS current",
      [tokenHash, bootId]))).rows[0]?.current === true;
  }

  private refuse(key: string, sliding: boolean): void {
    this.refused.delete(key);
    if (this.refused.size >= MAX_REFUSED) this.refused.delete(this.refused.keys().next().value!);
    this.refused.set(key, { until: this.clock() + REFUSED_MS, sliding });
  }

  private start(): Promise<void> {
    const index = ++this.started;
    this.scanIndex = index;
    const scan = this.tick().catch(error => this.logger?.warn(`[cloud-v2] authority barrier failed (${(error as { code?: string }).code ?? "error"})`))
      .finally(() => { if (this.scanIndex === index) this.scanning = undefined; });
    this.scanning = scan;
    return scan;
  }

  async tick(): Promise<void> {
    // The proof's age starts before the read: a slow query never makes it look fresher.
    const observedAt = this.clock();
    this.attemptedAt = observedAt;
    const rows = await withSystemTx(this.pool, async tx => {
      // Rows a revoker holds are skipped, never waited on; the next scan takes them.
      await tx.query(`WITH target AS MATERIALIZED (
          SELECT c.id FROM cloud_v2_execution_contexts c
          JOIN cloud_v2_execution_boots b ON b.workspace_id=c.workspace_id AND b.boot_id=c.worker_boot_id
          JOIN cloud_v2_workspaces w ON w.id=b.workspace_id AND w.worker_boot_id=b.boot_id AND w.worker_token_hash=b.worker_token_hash
            AND w.state IN ('creating','starting','running') AND w.execution_mode='active'
          WHERE b.authority_mode='message-authority-v1' AND b.replaced_by IS NULL AND c.state='active'
            AND b.authority_acked_sequence>=${SEQUENCE("b")} AND coalesce(${RECHECK("b")},'infinity')>clock_timestamp()
            AND NOT EXISTS(SELECT 1 FROM cloud_v2_execution_invalidations i WHERE i.workspace_id=b.workspace_id)
            AND c.expires_at<least(clock_timestamp()+make_interval(secs=>$1::double precision/1000),
              coalesce(${RECHECK("b")},'infinity')+make_interval(secs=>$3::double precision/1000))-make_interval(secs=>$2::double precision/1000)
          ORDER BY c.id FOR UPDATE OF c SKIP LOCKED)
        UPDATE cloud_v2_execution_contexts c SET expires_at=least(clock_timestamp()+make_interval(secs=>$1::double precision/1000),
          coalesce(${RECHECK("c")},'infinity')
            +make_interval(secs=>$3::double precision/1000))
        WHERE c.id IN (SELECT id FROM target)`, [AUTHORITY_RUNNING_CUTOFF_MS, EXTEND_GAIN_MS, AUTHORITY_RECHECK_GRACE_MS]);
      // Read after the extension so each boot's persisted minimum includes it. A pending cut-off (an invalidation
      // maintenance has not applied yet) withholds freshness: its contexts may still be active.
      return (await tx.query<Row>(`SELECT b.workspace_id,b.boot_id,b.worker_token_hash,${SEQUENCE("b")}::text AS sequence,
        b.authority_acked_sequence::text AS acked,${MS_LEFT(RECHECK("b"))} AS recheck_ms,
        ${MS_LEFT("(SELECT min(c.expires_at) FROM cloud_v2_execution_contexts c WHERE c.workspace_id=b.workspace_id AND c.worker_boot_id=b.boot_id AND c.state='active')")} AS persisted_ms,
        EXISTS(SELECT 1 FROM cloud_v2_execution_invalidations i WHERE i.workspace_id=b.workspace_id) AS cutoff ${BOOTS}`)).rows;
    });
    const next = new Map<string, Entry>();
    for (const row of rows) {
      const key = `${row.worker_token_hash.toString("hex")}:${row.boot_id}`;
      const recheck = row.recheck_ms === null ? Infinity : Number(row.recheck_ms);
      const fresh = BigInt(row.acked) >= BigInt(row.sequence) && recheck > 0 && !row.cutoff;
      const previous = this.boots.get(key);
      // Measured from the read's start, later database times only shorten these horizons.
      const horizonMs = Math.min(AUTHORITY_RUNNING_CUTOFF_MS, recheck + AUTHORITY_RECHECK_GRACE_MS,
        row.persisted_ms === null ? Infinity : Number(row.persisted_ms));
      next.set(key, { workspaceId: row.workspace_id, bootId: row.boot_id, tokenHash: row.worker_token_hash,
        sequence: BigInt(row.sequence), acked: BigInt(row.acked), fresh,
        observedAt: fresh ? observedAt : previous?.observedAt ?? observedAt, horizonMs: fresh ? horizonMs : previous?.horizonMs ?? 0 });
      this.refused.delete(key);
    }
    this.boots.clear();
    for (const [key, value] of next) this.boots.set(key, value);
  }

  /** The boot's state, found only by the worker credential that owns it. */
  lookup(token: string, bootId: string): AuthorityBootState | undefined {
    const entry = this.boots.get(this.key(token, bootId));
    if (!entry) return undefined;
    const { tokenHash: _hash, observedAt, horizonMs, ...state } = entry;
    const elapsed = Math.max(0, this.clock() - observedAt);
    return { ...state, ageMs: elapsed, untilMs: horizonMs - elapsed };
  }

  /** A worker's acknowledgement moves the in-memory copy at once; the database row is written by the caller. */
  acknowledged(token: string, bootId: string, acked: bigint): void {
    const entry = this.boots.get(this.key(token, bootId));
    if (entry && acked > entry.acked) entry.acked = acked;
  }

  private key(token: string, bootId: string): string { return `${hashCloudV2Token(token).toString("hex")}:${bootId.toLowerCase()}`; }

  async close(): Promise<void> {
    this.closed = true;
    await this.scanning;
  }
}
