import type Database from "better-sqlite3";

const day = 86_400_000;
const historyBytes = 5_000_000_000;

export function prune(db: Database.Database, now: number) {
  db.prepare("DELETE FROM drive_files WHERE deleted_at <= ?").run(now - 30 * day);
  // Rank before excluding the head so it can be the day's last save too.
  db.prepare(
    `WITH daily AS (
    SELECT v.id, f.newest_id, v.created_at,
      row_number() OVER (PARTITION BY v.file_id, v.created_at / 86400000 ORDER BY v.number DESC) AS rank
    FROM drive_versions v JOIN drive_files f ON f.id=v.file_id
  ) DELETE FROM drive_versions WHERE id IN (
    SELECT id FROM daily WHERE id<>newest_id AND (created_at <= ? OR (created_at < ? AND rank>1))
  )`,
  ).run(now - 30 * day, now - day);
  db.prepare(
    `WITH history AS (
    SELECT v.id, sum(v.bytes) OVER (PARTITION BY f.drive_id ORDER BY v.created_at DESC,v.rowid DESC ROWS UNBOUNDED PRECEDING) AS total
    FROM drive_versions v JOIN drive_files f ON f.id=v.file_id WHERE v.id<>f.newest_id
  ) DELETE FROM drive_versions WHERE id IN (SELECT id FROM history WHERE total>?)`,
  ).run(historyBytes);
}

export function sizes(db: Database.Database, scope: { drive: string } | { organization: string | null }) {
  const drive = "drive" in scope;
  return db
    .prepare(
      `SELECT
    coalesce(sum(v.bytes) FILTER (WHERE v.id=f.newest_id AND f.deleted_at IS NULL),0) AS current,
    coalesce(sum(v.bytes) FILTER (WHERE v.id<>f.newest_id),0) AS history,
    coalesce(sum(v.bytes) FILTER (WHERE v.id=f.newest_id AND f.deleted_at IS NOT NULL),0) AS bin
    FROM drives d JOIN drive_files f ON f.drive_id=d.id JOIN drive_versions v ON v.file_id=f.id
    WHERE ${drive ? "d.id=?" : "d.organization_id IS ?"}`,
    )
    .get(drive ? scope.drive : scope.organization) as { current: number; history: number; bin: number };
}
