import type pg from "pg";
import { withSystemStatement } from "../db.js";
import { sql, type SqlFragment } from "../sql-fragment.js";

export type CloudV2SweepCategory = "lifecycle" | "computers" | "readyCopies";
export type CloudV2SweepDue = Record<CloudV2SweepCategory, boolean>;

/** Each category's due work as one boolean expression, built from the same
 * fragments its sweep statements use. An absent category is always due. */
export type CloudV2SweepSources = Partial<Record<CloudV2SweepCategory, (now: Date) => SqlFragment>>;

/** Whether any candidate source (`FROM … WHERE …`, as its sweep statement selects from it) has a row. */
export function anyRow(sources: readonly SqlFragment[]): SqlFragment {
  const [first, ...rest] = sources.map(source => sql`EXISTS (SELECT 1 ${source})`);
  if (!first) throw new Error("sweep_sources_empty");
  return rest.reduce((all, next) => sql`${all} OR ${next}`, first);
}

/** One statement, one round trip: which scheduled categories have due work. */
export class CloudV2SweepProbe {
  constructor(private readonly pool: pg.Pool, private readonly sources: CloudV2SweepSources) {}

  async due(now: Date): Promise<CloudV2SweepDue> {
    const expression = (category: CloudV2SweepCategory) => this.sources[category]?.(now) ?? sql`true`;
    const { rows } = await withSystemStatement<{ lifecycle: boolean; computers: boolean; ready_copies: boolean }>(this.pool,
      sql`SELECT (${expression("lifecycle")}) AS lifecycle, (${expression("computers")}) AS computers, (${expression("readyCopies")}) AS ready_copies`);
    const row = rows[0];
    if (!row) throw new Error("sweep_probe_empty");
    return { lifecycle: row.lifecycle, computers: row.computers, readyCopies: row.ready_copies };
  }
}
