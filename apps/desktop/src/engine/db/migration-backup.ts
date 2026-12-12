// Local migrations are forward-only; the desktop's recovery copy is best effort and must not block launch.
// A foreground host requires it (database.ts requireMigrationBackup).

import type Database from "better-sqlite3";
import { chmodSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

const KEEP = 2;

/** The recorded schema version, or null when the database holds tables but no
 * migration record (a schema this engine cannot identify). */
function appliedVersion(db: Database.Database): number | null {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  const row = table ? (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null }) : { v: null };
  if (row.v !== null) return row.v;
  const other = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' LIMIT 1")
    .get();
  return other ? null : 0;
}

const backupName = (file: string) => new RegExp(`^${path.basename(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.pre-migration-v[0-9]+-[0-9TZ]+\\.bak$`);

/** Oldest first so retention removes the oldest copies. */
export function migrationBackups(file: string): string[] {
  const pattern = backupName(file), dir = path.dirname(file);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const stamp = (name: string) => name.slice(name.lastIndexOf("-") + 1);
  return names.filter(name => pattern.test(name)).sort((a, b) => stamp(a).localeCompare(stamp(b))).map(name => path.join(dir, name));
}

export type MigrationBackup =
  | { outcome: "not-needed" }
  | { outcome: "unrecognized"; reason: "unversioned" | "newer"; version?: number }
  | { outcome: "created"; file: string }
  | { outcome: "failed"; error: Error };

/** A pre-migration copy, or why none was made: an empty or current database
 * needs none; tables without a migration record, or a schema newer than this
 * engine, are unrecognized rather than assumed fresh. */
export function prepareMigrationBackup(db: Database.Database, file: string, latest: number, now = () => new Date()): MigrationBackup {
  if (file === ":memory:") return { outcome: "not-needed" };
  try {
    const applied = appliedVersion(db);
    if (applied === null) return { outcome: "unrecognized", reason: "unversioned" };
    if (applied > latest) return { outcome: "unrecognized", reason: "newer", version: applied };
    if (applied === 0 || applied === latest) return { outcome: "not-needed" };
    const stamp = now().toISOString().replace(/[-:.]/g, "");
    const target = `${file}.pre-migration-v${applied}-${stamp}.bak`;
    // VACUUM INTO writes a consistent single-file copy, WAL contents included.
    db.prepare("VACUUM INTO ?").run(target);
    chmodSync(target, 0o600);
    for (const old of migrationBackups(file).slice(0, -KEEP)) rmSync(old, { force: true });
    return { outcome: "created", file: target };
  } catch (error) {
    return { outcome: "failed", error: error instanceof Error ? error : new Error(String(error)) };
  }
}

export function backupBeforeMigrations(db: Database.Database, file: string, latest: number, now = () => new Date()): string | null {
  const backup = prepareMigrationBackup(db, file, latest, now);
  if (backup.outcome === "failed") {
    console.warn(`[zeros-db] copy before migrations skipped: ${backup.error.message}`);
    return null;
  }
  return backup.outcome === "created" ? backup.file : null;
}
