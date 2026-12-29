import type pg from "pg";
import { withSystemTx } from "../db.js";
import { signer, type DriveSettings } from "./settings.js";

type Claim = {
  id: string;
  drive_id: string;
  machine: string | null;
  org_id: string;
  binned: boolean | null;
  revision: string;
};

// On commit LISTEN wakes every replica. An expired claim needs no special
// recovery if a process dies between sending a removal and recording the ack.
export class DriveRemovals {
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  private readonly seal;
  constructor(
    private readonly pool: pg.Pool,
    private readonly settings: DriveSettings,
    private readonly send = fetch,
  ) {
    this.seal = signer(settings);
  }
  private retryUntil = 0;
  notify(signal = true) {
    // All listeners check again after the lease, even if a different worker
    // won the claim and went away before delivery.
    if (signal) this.retryUntil = Date.now() + 4000;
    if (this.stopped) return;
    clearTimeout(this.timer);
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain()
      .catch(() => {
        this.retryUntil = Date.now() + 4000;
        console.warn("[drive] removal delivery will retry");
      })
      .finally(() => {
        this.running = null;
        if (this.stopped) return;
        if (this.again) {
          this.again = false;
          this.notify();
        } else this.timer = setTimeout(() => this.notify(false), Date.now() < this.retryUntil ? 1100 : 60000);
      });
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
  private async drain() {
    do {
      const rows = await withSystemTx(
        this.pool,
        async (tx) =>
          (
            await tx.query<Claim>(`
        WITH expired AS (
          DELETE FROM drive_grants WHERE id IN (SELECT id FROM drive_grants WHERE expires_at < now()-interval '5 minutes' ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED)
        ), pending AS (
          SELECT id FROM drive_grants WHERE due_at <= now() AND expires_at >= now()-interval '5 minutes'
            ORDER BY due_at LIMIT 100 FOR UPDATE SKIP LOCKED
        ), grants AS (
        UPDATE drive_grants g SET due_at=clock_timestamp()+interval '1 second'
        FROM pending WHERE g.id=pending.id RETURNING g.id,g.drive_id,g.machine,g.revision,g.org_id,NULL::boolean AS binned
        ), space AS (
          UPDATE drive_space_events SET due_at=clock_timestamp()+interval '1 second'
          WHERE id IN (SELECT id FROM drive_space_events WHERE due_at<=now() ORDER BY due_at LIMIT 100 FOR UPDATE SKIP LOCKED)
          RETURNING id,drive_id,NULL::text AS machine,revision,org_id,binned
        )
        SELECT * FROM grants UNION ALL SELECT * FROM space`)
          ).rows,
      );
      if (!rows.length) return;
      const deferred: string[] = [];
      const done = await Promise.all(
        rows.map(async (r) => {
          const space = r.binned !== null;
          const token = this.seal(space ? "drive-space-v1." : "drive-remove-v1.", {
            drive: r.drive_id,
            ...(space ? { org: r.org_id, binned: r.binned } : { machine: r.machine }),
            revision: Number(r.revision),
            expires: Date.now() + 120000,
          });
          try {
            const res = await this.send(this.settings.origin + (space ? "/space" : "/revoke"), {
              method: "POST",
              headers: { Authorization: "Bearer " + token },
              redirect: "error",
              signal: AbortSignal.timeout(850),
            });
            await res.body?.cancel();
            // Restoring a Drive may have to wait for another Drive to free space.
            if (r.binned === false && res.status === 409) {
              deferred.push(r.id);
              return undefined;
            }
            return res.status === 204 ? r.id : null;
          } catch {
            return null;
          }
        }),
      );
      if (done.includes(null)) this.retryUntil = Date.now() + 4000;
      const ack = done.filter((id) => id != null);
      if (ack.length || deferred.length)
        await withSystemTx(this.pool, async (tx) => {
          await tx.query(
            `WITH delayed AS (
              UPDATE drive_space_events SET due_at=clock_timestamp()+interval '1 minute' WHERE id=ANY($2::uuid[])
            ), cleared AS (DELETE FROM drive_space_events WHERE id=ANY($1::uuid[]))
            DELETE FROM drive_grants WHERE id=ANY($1::uuid[]) AND due_at IS NOT NULL`,
            [ack, deferred],
          );
        });
      if (rows.length < 100) return;
    } while (!this.stopped);
  }
}
