import type pg from "pg";
import { withSystemTx } from "../db.js";
import { signer, type DriveSettings } from "./settings.js";

type Step = "close" | "objects" | "room" | "finish";
type Work = { drive_id: string; org_id: string; step: Step };
const due = `d.project_id IS NULL AND d.emptying_at IS NULL
  AND d.deleted_at<=now()-interval '30 days' AND d.purge_after<=now()
  AND (d.kind='project' OR (d.kind='private' AND EXISTS (
    SELECT 1 FROM organization_members m WHERE m.org_id=d.org_id AND m.user_id=d.person_id)))`;

// One replica gets this UTC night. A crash after commit leaves every
// unfinished address in the queue for the following night.
export async function claimNight(pool: pg.Pool): Promise<Work[]> {
  return withSystemTx(pool, async (tx) => {
    const won = await tx.query(
      "INSERT INTO drive_emptying_nights(night) VALUES((now() AT TIME ZONE 'UTC')::date) ON CONFLICT DO NOTHING",
    );
    if (!won.rowCount) return [];
    // Count, brake and choose from one snapshot, including addresses
    // orphaned by organization deletion. UPDATE rechecks the bin after
    // waiting for a concurrent restore. Later restores hit the row fence.
    const result = await tx.query<{ total: number; newly: number; pause: boolean; work: Work | null }>(`
      WITH ready AS MATERIALIZED (
        SELECT e.drive_id,e.org_id,e.step,e.queued_at FROM drive_emptyings e
        LEFT JOIN drives d ON d.id=e.drive_id
        WHERE d.id IS NULL OR d.emptying_at IS NOT NULL
        UNION ALL
        SELECT id,org_id,NULL,purge_after FROM drives d WHERE ${due}
      ), arrived AS (
        INSERT INTO drive_emptying_due(drive_id,position_at)
        SELECT drive_id,queued_at FROM ready ON CONFLICT DO NOTHING RETURNING drive_id
      ), departed AS (
        DELETE FROM drive_emptying_due q WHERE NOT EXISTS(SELECT 1 FROM ready r WHERE r.drive_id=q.drive_id)
      ), totals AS (
        SELECT ((SELECT count(*) FROM drives)+(SELECT count(*) FROM drive_emptyings e
          WHERE NOT EXISTS(SELECT 1 FROM drives d WHERE d.id=e.drive_id)))::int AS total,
          (SELECT count(*) FROM arrived)::int AS newly,
          EXISTS(SELECT 1 FROM drive_emptying_nights
            WHERE paused AND night>(now() AT TIME ZONE 'UTC')::date-7) AS waiting
      ), brake AS (
        SELECT *,NOT waiting AND total>=20 AND newly>total/4 AS pause FROM totals
      ), candidates AS MATERIALIZED (
        SELECT r.* FROM ready r LEFT JOIN drive_emptying_due q USING(drive_id)
        ORDER BY coalesce(q.position_at,r.queued_at),r.drive_id
        LIMIT (SELECT CASE WHEN waiting OR pause THEN 0 ELSE greatest(20,total/20) END FROM brake)
      ), claimed AS (
        UPDATE drives d SET emptying_at=clock_timestamp()
        FROM candidates c WHERE c.step IS NULL AND d.id=c.drive_id AND ${due}
        RETURNING d.id,d.org_id
      ), queued AS (
        INSERT INTO drive_emptyings(drive_id,org_id) SELECT id,org_id FROM claimed
        ON CONFLICT(drive_id) DO UPDATE SET step='close',org_id=excluded.org_id
        RETURNING drive_id,org_id,step
      ), work AS (
        SELECT * FROM queued UNION ALL
        SELECT drive_id,org_id,step FROM candidates WHERE step IS NOT NULL
      )
      SELECT total,newly,pause,row_to_json(work) AS work FROM brake LEFT JOIN work ON true`);
    const { total, newly, pause } = result.rows[0]!;
    if (pause) {
      await tx.query("UPDATE drive_emptying_nights SET paused=true WHERE night=(now() AT TIME ZONE 'UTC')::date");
      console.warn("[drive] emptying paused", { due: newly, total });
    }
    return result.rows.flatMap((row) => row.work ?? []);
  });
}

export class DriveEmptying {
  private readonly seal;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  constructor(
    private readonly pool: pg.Pool,
    private readonly settings: DriveSettings,
    private readonly send = fetch,
  ) {
    this.seal = signer(settings);
  }
  start() {
    this.running = this.night()
      .catch(() => {
        console.warn("[drive] emptying will retry");
      })
      .finally(() => {
        if (!this.stopped) this.timer = setTimeout(() => this.start(), 86400000 - (Date.now() % 86400000) + 1000);
      });
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }
  async night() {
    const jobs = (await claimNight(this.pool)).values();
    const run = async () => {
      for (const job of jobs) {
        if (this.stopped) return;
        try {
          await this.process(job);
        } catch {
          console.warn("[drive] unfinished emptying will resume next night");
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, run));
  }
  private async process(job: Work) {
    const { drive_id: drive, org_id: org } = job;
    // Only attempts move to the tail. A crash after claiming an entire
    // batch leaves the untouched jobs in their original positions.
    await withSystemTx(this.pool, (tx) =>
      tx.query("UPDATE drive_emptying_due SET position_at=clock_timestamp() WHERE drive_id=$1", [drive]),
    );
    let step = job.step;
    let retried = false;
    while (!this.stopped && step !== "finish") {
      const token = this.seal("drive-empty-v1.", { drive, org, step, expires: Date.now() + 120000 });
      const result = await this.send(this.settings.origin + "/empty", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(30000),
        headers: { Authorization: "Bearer " + token },
      });
      await result.body?.cancel();
      if (result.status === 202 && step === "objects") continue;
      // A lost closure marker or a late PUT both require a fresh
      // confirmation that the room is shut before another prefix sweep.
      const again = step !== "close" && result.status === 409;
      if (!again && result.status !== 204) throw Error("incomplete");
      const next: Step = again ? "close" : step === "close" ? "objects" : step === "objects" ? "room" : "finish";
      const moved = await withSystemTx(this.pool, (tx) =>
        tx.query("UPDATE drive_emptyings SET step=$3 WHERE drive_id=$1 AND step=$2", [drive, step, next]),
      );
      if (!moved.rowCount) return;
      if (again && retried) throw Error("prefix changed");
      retried ||= again;
      step = next;
    }
    if (this.stopped) return;
    await withSystemTx(this.pool, async (tx) => {
      if (!(await tx.query("DELETE FROM drive_emptyings WHERE drive_id=$1 AND step='finish'", [drive])).rowCount)
        return;
      await tx.query("DELETE FROM drive_emptying_due WHERE drive_id=$1", [drive]);
      await tx.query("DELETE FROM drive_grants WHERE drive_id=$1", [drive]);
      await tx.query("DELETE FROM drive_space_events WHERE drive_id=$1", [drive]);
      await tx.query("DELETE FROM drives WHERE id=$1 AND org_id=$2 AND emptying_at IS NOT NULL", [drive, org]);
    });
  }
}
