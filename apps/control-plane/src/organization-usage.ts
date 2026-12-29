import type { Tx } from "./db.js";

export interface UsageObservation {
  orgId: string;
  kind: "connection_messages" | "storage_bytes";
  scope: string;
  amount: number;
  observedAt: Date;
}

// Writers retry the same total with its original observation time and counter ID.
export async function recordUsage(tx: Tx, observation: UsageObservation): Promise<void> {
  const { orgId, kind, scope, amount, observedAt } = observation;
  if (!Number.isSafeInteger(amount) || amount < 0) throw new RangeError("Invalid usage amount");
  if (!Number.isFinite(observedAt.getTime())) throw new RangeError("Invalid usage timestamp");
  await tx.query("SELECT record_usage($1,$2,$3,$4,$5)", [orgId, kind, scope, amount, observedAt]);
}

export async function organizationUsage(tx: Tx, orgId: string, from: Date, until: Date) {
  const hour = 3_600_000;
  if (from.getTime() % hour !== 0 || until.getTime() % hour !== 0 || from > until)
    throw new RangeError("Expected an ordered interval of whole UTC hours");

  // Only messages use the requested interval. A drive's last observation stays
  // in effect across hour and month boundaries until it reports a new size.
  const { rows: [row] } = await tx.query<{ messages: string; bytes: string }>(`
    SELECT coalesce((
      SELECT sum(amount) FROM organization_usage
      WHERE org_id=$1 AND kind='connection_messages' AND hour_start >= $2 AND hour_start < $3
    ),0)::text AS messages, coalesce((
      SELECT sum(amount) FROM (
        SELECT DISTINCT ON (scope) amount FROM organization_usage
        WHERE org_id=$1 AND kind='storage_bytes' ORDER BY scope,hour_start DESC
      ) drives
    ),0)::text AS bytes
    WHERE public.app_require_system()
  `, [orgId, from, until]);
  return { connectionMessages: BigInt(row!.messages), storageBytes: BigInt(row!.bytes) };
}
