import { setImmediate } from "node:timers/promises";
import type Database from "better-sqlite3";

const day = 86_400_000;
const historyBytes = 5_000_000_000;

// Page by file and version number. The scratch index keeps the byte-budget
// pass ordered without a blocking sort of the entire history or a long lock.
export async function prune(db: Database.Database, now: number, signal?: AbortSignal) {
  const expireReceipts = db.prepare(`DELETE FROM drive_saves WHERE rowid IN
    (SELECT rowid FROM drive_saves WHERE created_at < ? ORDER BY created_at LIMIT 256)`);
  while (!signal?.aborted && expireReceipts.run(now - 90 * day).changes === 256) await setImmediate();
  const files = db.prepare(`SELECT f.id,f.deleted_at,f.change,EXISTS(
    SELECT 1 FROM drive_versions v JOIN drive_saves s ON s.save_id=v.save_id
    WHERE v.id=f.newest_id AND s.request='["deleteMany"]') AS bulk FROM drive_files f WHERE f.drive_id=?`);
  const versions = db.prepare(`SELECT rowid,number,bytes,created_at,replaced_at,
    EXISTS(SELECT 1 FROM drive_copies c WHERE c.file_id=v.file_id AND (c.version_id=v.id OR c.version_id IN (
      SELECT id FROM drive_additions a WHERE a.file_id=v.file_id AND a.number=v.number))) pinned
    FROM drive_versions v WHERE file_id=? AND number>? ORDER BY number LIMIT 256`);
  const forget = db.prepare("UPDATE drives SET forgotten=max(forgotten,?) WHERE id=?");
  const expire = db.prepare(
    "DELETE FROM drive_files WHERE id=? AND NOT EXISTS(SELECT 1 FROM drive_copies WHERE file_id=?)",
  );
  const removeRow = db.prepare(`DELETE FROM drive_versions WHERE rowid=? AND replaced_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM drive_copies c WHERE c.file_id=drive_versions.file_id AND (c.version_id=drive_versions.id OR c.version_id IN (
      SELECT id FROM drive_additions a WHERE a.file_id=drive_versions.file_id AND a.number=drive_versions.number)))
    RETURNING file_id,number,kind`);
  const discardGroup = db.prepare("DELETE FROM drive_additions WHERE file_id=? AND number=?");
  const remove = (id: number) => {
    const row = removeRow.get(id) as { file_id: string; number: number; kind: string } | undefined;
    if (row?.kind === "added") discardGroup.run(row.file_id, row.number);
    return !!row;
  };
  for (const drive of db.prepare("SELECT id FROM drives").pluck().all() as string[]) {
    db.exec(
      "CREATE TEMP TABLE drive_history (stamp INTEGER, ref INTEGER, bytes INTEGER, PRIMARY KEY(stamp,ref)) WITHOUT ROWID",
    );
    try {
      const keep = db.prepare("INSERT INTO drive_history VALUES(?,?,?)");
      const list = files.all(drive) as { id: string; change: number; deleted_at: number | null; bulk: number }[];
      let at = 0,
        number = 0,
        total = 0;
      const batch = db.transaction(() => {
        let left = 256;
        while (at < list.length && left > 0) {
          const file = list[at];
          if (file.deleted_at !== null && file.deleted_at <= now - 30 * day && expire.run(file.id, file.id).changes) {
            forget.run(file.change, drive);
            at++;
            left -= 32;
            continue;
          }
          if (file.bulk && file.deleted_at !== null && file.deleted_at > now - 30 * day) {
            at++;
            left--;
            continue;
          }
          const rows = versions.all(file.id, number) as {
            rowid: number;
            number: number;
            bytes: number;
            created_at: number;
            replaced_at: number | null;
            pinned: number;
          }[];
          for (const row of rows) {
            number = row.number;
            const stamp = row.replaced_at;
            if (stamp === null) continue;
            const daily = Math.floor(row.created_at / day) < Math.floor(stamp / day);
            if (!row.pinned && (stamp <= now - 30 * day || (!daily && stamp < now - day))) {
              remove(row.rowid);
              continue;
            }
            total += row.bytes;
            if (!row.pinned) keep.run(stamp, row.rowid, row.bytes);
          }
          left -= rows.length + 1;
          if (rows.length < 256) {
            at++;
            number = 0;
          }
        }
      });
      while (at < list.length) {
        if (signal?.aborted) return;
        batch();
        await setImmediate();
      }
      const oldest = db.prepare("SELECT * FROM drive_history ORDER BY stamp,ref LIMIT 256");
      const discard = db.prepare("DELETE FROM drive_history WHERE stamp=? AND ref=?");
      const trim = db.transaction(() => {
        const rows = oldest.all() as { stamp: number; ref: number; bytes: number }[];
        for (const row of rows) {
          if (total <= historyBytes) break;
          if (remove(row.ref)) total -= row.bytes;
          discard.run(row.stamp, row.ref);
        }
        return rows.length;
      });
      while (!signal?.aborted && total > historyBytes && trim()) await setImmediate();
    } finally {
      db.exec("DROP TABLE temp.drive_history");
    }
  }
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
