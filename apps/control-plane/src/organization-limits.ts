// What a plan's limits would stop. ORGANIZATION_LIMITS=note counts and notes, and refuses nothing.
import pg from "pg";
import { CANONICAL_UUID } from "./db-context.js";
import { withSystemTx, type Tx } from "./db.js";
import { MACHINE_SIZES, ORGANIZATION_PLANS, PLAN_IDS, type PlanId } from "./plans.js";

/** Where work starts. One action can pass two of them: a send, and the wake that it causes. */
export type LimitMoment = "create" | "start" | "open" | "send" | "wake" | "pull";
type Answer = { answer: "allowed"; error?: string } | { answer: "allowed" | "noted"; plan: PlanId; given: boolean; day: string; counted: Count | null };
/** A row of organization_cloud_usage as PostgreSQL wrote it, so its times keep their microseconds. */
type Count = object;
type Note = { org_id: string; limit_name: "cloud_minutes"; moment: LimitMoment; day: string; plan: PlanId; given: boolean; answer: "noted"; times: number };

const MINUTE_LIMITS = JSON.stringify(Object.fromEntries(PLAN_IDS.map(id => [id, ORGANIZATION_PLANS[id].cloudMinutesPerMonth])));
const SIZE_FACTORS = JSON.stringify(Object.fromEntries(MACHINE_SIZES.map(size => [size.cpus, size.cloudMinutesPerMinute])));
const WRITE_MS = 1_000, NOTE_MS = 60_000;
const NEWER_COUNT = `ON CONFLICT (org_id,period_start) DO UPDATE SET seconds_by_size=excluded.seconds_by_size,
  cloud_minutes=excluded.cloud_minutes,counted_at=excluded.counted_at WHERE organization_cloud_usage.counted_at<excluded.counted_at`;

const code = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "unknown");
const isDatabaseError = (error: unknown): error is pg.DatabaseError => error instanceof pg.DatabaseError;

export class OrganizationLimits {
  private counts: Count[] = [];
  private notes = new Map<string, Note>();
  private readonly wakes = new Set<string>();
  private readonly failures = new Map<string, number>();
  /** A person waits for a question. 500 workspaces are counted again in 30 ms; what takes longer than this is let through. */
  askTimeoutMs = 250;

  constructor(private readonly pool: pg.Pool, private readonly logger: { warn(line: string): void }) {}

  /** Asks inside the transaction that starts the work and changes nothing in it. Nothing here waits for a write. */
  async ask(tx: Tx, organizationId: string, moment: Exclude<LimitMoment, "wake">): Promise<void> {
    await this.question(tx, organizationId.toLowerCase(), moment);
  }

  /** For the sweep that wakes sleeping workspaces and holds all their locks meanwhile: no question for an organization
   * that has its note of this minute, and none after one that failed. */
  async askWaking(tx: Tx, organizationIds: readonly string[]): Promise<void> {
    for (const id of new Set(organizationIds)) {
      if (!this.wakes.has(id) && !await this.question(tx, id, "wake")) return;
    }
  }

  /** False when it got no answer. */
  private async question(tx: Tx, id: string, moment: LimitMoment): Promise<boolean> {
    if (!CANONICAL_UUID.test(id)) return this.failed("organization_id");
    // A missing function or an early cancellation can abort the statement outside its handler.
    // Roll back even a successful read to restore the caller's settings in the same round trip.
    const restore = "ROLLBACK TO SAVEPOINT limit_check; RELEASE SAVEPOINT limit_check";
    let replies: pg.QueryResult<{ reply: Answer }>[];
    try {
      replies = await tx.query(`SAVEPOINT limit_check;
        SET LOCAL statement_timeout='${this.askTimeoutMs}ms';
        SELECT public.organization_work_check('${id}','${MINUTE_LIMITS}','${SIZE_FACTORS}') AS reply;
        ${restore}`) as unknown as typeof replies;
    } catch (error) {
      if (!isDatabaseError(error) || error.severity !== "ERROR" || error.code?.startsWith("08")) throw error;
      await tx.query(restore);
      return this.failed(code(error));
    }
    const reply = replies[2]!.rows[0]!.reply;
    if ("error" in reply && reply.error) return this.failed(reply.error);
    if (!("plan" in reply)) return true;
    if (reply.counted) this.counts.push(reply.counted);
    if (reply.answer !== "noted") return true;
    if (moment === "wake") this.wakes.add(id);
    this.add({ org_id: id, limit_name: "cloud_minutes", moment, day: reply.day, plan: reply.plan, given: reply.given, answer: "noted", times: 1 });
    return true;
  }

  private failed(reason: string): false {
    this.failures.set(reason, (this.failures.get(reason) ?? 0) + 1);
    return false;
  }

  private add(note: Note) {
    const key = JSON.stringify({ ...note, times: undefined }), saved = this.notes.get(key);
    if (saved) saved.times += note.times;
    else this.notes.set(key, note);
  }

  /** The numbers counted while answering. Whoever counted later wins, whoever writes later. */
  async writeCounts(): Promise<void> {
    const counts = this.counts;
    this.counts = [];
    if (counts.length) await this.write("counts", tx => tx.query(`INSERT INTO organization_cloud_usage
      SELECT DISTINCT ON (c.org_id,c.period_start) c.* FROM jsonb_populate_recordset(NULL::organization_cloud_usage,$1) c
      JOIN organizations o ON o.id=c.org_id ORDER BY c.org_id,c.period_start,c.counted_at DESC ${NEWER_COUNT}`, [JSON.stringify(counts)]));
  }

  async writeNotes(): Promise<void> {
    if (this.failures.size) this.logger.warn(`[limits] checks_unavailable ${[...this.failures].map(([name, times]) => `${name}=${times}`).join(" ")}`);
    this.failures.clear();
    this.wakes.clear();
    const notes = this.notes;
    this.notes = new Map();
    if (!notes.size) return;
    const written = await this.write("notes", tx => tx.query(`INSERT INTO organization_limit_notes AS saved
        (org_id,limit_name,moment,day,plan,given,answer,times)
      SELECT n.org_id,n.limit_name,n.moment,n.day,n.plan,n.given,n.answer,n.times
      FROM jsonb_populate_recordset(NULL::organization_limit_notes,$1) n JOIN organizations o ON o.id=n.org_id
      ORDER BY n.org_id,n.day,n.limit_name,n.moment,n.plan,n.given,n.answer
      ON CONFLICT (org_id,day,limit_name,moment,plan,given,answer) DO UPDATE SET times=saved.times+excluded.times`, [JSON.stringify([...notes.values()])]));
    if (!written) for (const note of notes.values()) this.add(note);
  }

  /** Every organization with a machine awake, or asleep since its last count. Another server's count of this minute is enough. */
  async countAwake(): Promise<void> {
    await this.write("awake", tx => tx.query(`INSERT INTO organization_cloud_usage
      SELECT c.* FROM organization_cloud_counts(ARRAY(
        SELECT a.org_id FROM (
          SELECT w.org_id FROM cloud_v2_workspaces w WHERE w.state='running' AND w.archived_at IS NULL
          UNION SELECT u.org_id FROM organization_cloud_usage u WHERE u.period_start=date_trunc('month',now(),'UTC')
            AND EXISTS (SELECT 1 FROM cloud_awake_periods p WHERE p.org_id=u.org_id AND p.ended_at>u.counted_at)
        ) a WHERE NOT EXISTS (SELECT 1 FROM organization_cloud_usage u WHERE u.org_id=a.org_id
          AND u.period_start=date_trunc('month',now(),'UTC') AND u.counted_at>now()-interval '50 seconds')
        ORDER BY a.org_id),$1) c ${NEWER_COUNT}`, [SIZE_FACTORS]));
  }

  private async write(what: string, run: (tx: Tx) => Promise<unknown>): Promise<boolean> {
    try { await withSystemTx(this.pool, run); return true; }
    catch (error) { this.logger.warn(`[limits] ${what}_not_written ${code(error)}`); return false; }
  }

  /** `count`: this process also keeps the numbers of organizations with a machine awake. */
  start(options: { count: boolean }): () => Promise<void> {
    let running: Promise<void> | undefined, next = Date.now() + NOTE_MS;
    const run = async () => {
      if (this.counts.length) await this.writeCounts();
      if (Date.now() < next) return;
      next = Date.now() + NOTE_MS;
      await this.writeNotes();
      if (options.count) await this.countAwake();
    };
    const timer = setInterval(() => { running ??= run().finally(() => { running = undefined; }); }, WRITE_MS);
    timer.unref();
    return async () => { clearInterval(timer); await running; await this.writeNotes(); };
  }
}
