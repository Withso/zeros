const day = 86_400_000;

export function receiptCutoff(now: number, days = 90) {
  return now - days * day;
}

// Expiry of a file also drops its versions. A pinned copy may veto expiry,
// in which case its versions go through the usual per-row decision.
export function retainFile(file: { deleted_at: number | null; bulk: boolean | number }, now: number) {
  if (file.deleted_at === null) return "inspect";
  if (file.deleted_at <= now - 30 * day) return "expire";
  return file.bulk ? "protect" : "inspect";
}

export interface HistoryRow {
  created_at: number;
  replaced_at: number | null;
  pinned: boolean | number;
}

export function retainVersion(row: HistoryRow, now: number) {
  const stamp = row.replaced_at;
  if (stamp === null) return "current";
  if (row.pinned) return "pinned";
  const daily = Math.floor(row.created_at / day) < Math.floor(stamp / day);
  if (stamp <= now - 30 * day || (!daily && stamp < now - day)) return "remove";
  return "budget";
}

// Feed the survivors oldest replacement first. The adapter subtracts bytes
// only after a successful deletion, because a new pin can race a page.
export function overBudget(total: number, limit = 5_000_000_000) {
  return total > limit;
}

// A page is already ordered by replacement, oldest first. Return only the
// prefix needed to meet the budget. If a deletion was vetoed, re-evaluate
// the remaining candidates against the actual surviving total.
export function budgetRemovals<T extends { bytes: number }>(oldest: readonly T[], total: number, limit?: number) {
  let end = 0;
  while (end < oldest.length && overBudget(total, limit)) total -= oldest[end++].bytes;
  return oldest.slice(0, end);
}
