import type pg from "pg";
import { withSystemStatement } from "../db.js";
import { sql, SqlFragment } from "../sql-fragment.js";

export type CloudV2SweepCategory = "lifecycle" | "computers" | "readyCopies" | "bases" | "sharedBase" | "leases" | "heal"
  | "providerStop" | "checkpointRetry" | "maintenanceWake";
export type CloudV2SweepDue = Record<CloudV2SweepCategory, boolean>;
const CATEGORIES: readonly CloudV2SweepCategory[] = ["lifecycle", "computers", "readyCopies", "bases", "sharedBase", "leases", "heal",
  "providerStop", "checkpointRetry", "maintenanceWake"];
export const ALL_SWEEP_DUE: CloudV2SweepDue = Object.freeze(Object.fromEntries(CATEGORIES.map(category => [category, true])) as CloudV2SweepDue);

/** Each category's due work as one boolean expression, built from the same
 * fragments its sweep statements use. An absent category is always due. */
export type CloudV2SweepSources = Partial<Record<CloudV2SweepCategory, (now: Date) => SqlFragment>>;

/** Whether any candidate source (`FROM … WHERE …`, as its sweep statement selects from it) has a row. */
export function anyRow(sources: readonly SqlFragment[]): SqlFragment {
  const [first, ...rest] = sources.map(source => sql`EXISTS (SELECT 1 ${source})`);
  if (!first) throw new Error("sweep_sources_empty");
  return rest.reduce((all, next) => sql`${all} OR ${next}`, first);
}

/** What one probe statement found: the due categories and, when the probe was given the lifecycle's deadline
 * expression, the delay until the next lifecycle step (null: none pending; undefined: not read). */
export type CloudV2SweepRead = { due: CloudV2SweepDue; lifecycleNextMs?: number | null };

/** One statement, one round trip: which scheduled categories have due work. A source that cannot build its expression
 * makes only its own category due; a statement that fails makes every category due (the lifecycle's fallback). */
export class CloudV2SweepProbe {
  constructor(private readonly pool: pg.Pool, private readonly sources: CloudV2SweepSources,
    private readonly lifecycleNext?: SqlFragment) {}

  async due(now: Date): Promise<CloudV2SweepDue> {
    return (await this.read(now)).due;
  }

  async read(now: Date): Promise<CloudV2SweepRead> {
    const expression = (category: CloudV2SweepCategory) => {
      try { return this.sources[category]?.(now) ?? sql`true`; } catch { return sql`true`; }
    };
    const columns = CATEGORIES.map(category => sql`(${expression(category)})`);
    const next = this.lifecycleNext ? sql`, ${this.lifecycleNext} AS next` : sql``;
    const { rows } = await withSystemStatement<{ due: boolean[]; next?: number | null }>(this.pool,
      sql`SELECT ARRAY[${SqlFragment.list(columns)}] AS due${next}`);
    const row = rows[0];
    if (!row || row.due.length !== CATEGORIES.length) throw new Error("sweep_probe_empty");
    const due = Object.fromEntries(CATEGORIES.map((category, index) => [category, row.due[index] !== false])) as CloudV2SweepDue;
    return this.lifecycleNext ? { due, lifecycleNextMs: row.next ?? null } : { due };
  }
}
