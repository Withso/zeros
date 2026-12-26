// Local migrations are forward-only; the desktop's recovery copy is best effort and must not block launch.
// A foreground host requires it (database.ts requireMigrationBackup).

import type Database from "better-sqlite3";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

const KEEP_PREVIOUS = 1;

export type DatabaseSchema =
  | { kind: "empty" }
  | { kind: "versioned"; version: number }
  | { kind: "unrecognized"; reason: "unversioned" | "invalid-version" | "newer"; version?: number };

/** One number in the database (SQLite's `user_version`) says up to which step an app has to know them to work with it. It also names
 * the step it was written with, so that one left from an earlier step never speaks for a later one. */
export const neededStep = {
  write: (version: number, needed: number) => version * 1000 + needed,
  read(db: Database.Database, version: number): number {
    const value = db.pragma("user_version", { simple: true });
    return typeof value === "number" && value > 0 && Math.floor(value / 1000) === version ? value % 1000 : Infinity;
  },
};

/** Reads the schema without writing: an empty database, a recorded version,
 * or one this engine cannot identify (tables without a migration record, a
 * record that is not a positive whole version, or a newer schema). A newer
 * one counts as versioned when it says itself that an app with these steps
 * can work with it (`older` in migrations.ts). host.db never says so. */
export function classifyDatabaseSchema(db: Database.Database, latest: number): DatabaseSchema {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  const versions = table ? (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: unknown }>).map(row => row.version) : [];
  if (versions.some(v => typeof v !== "number" || !Number.isSafeInteger(v) || v < 1))
    return { kind: "unrecognized", reason: "invalid-version" };
  if (versions.length) {
    const version = Math.max(...(versions as number[]));
    return version <= latest || neededStep.read(db, version) <= latest
      ? { kind: "versioned", version } : { kind: "unrecognized", reason: "newer", version };
  }
  // substr, not LIKE: `_` is a LIKE wildcard, so a table named sqliteX would be missed.
  const other = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_' AND name <> 'schema_migrations' LIMIT 1")
    .get();
  return other ? { kind: "unrecognized", reason: "unversioned" } : { kind: "empty" };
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
  | { outcome: "unrecognized"; reason: "unversioned" | "invalid-version" | "newer"; version?: number }
  | { outcome: "created"; file: string }
  | { outcome: "failed"; error: Error };

function sync(target: string, flags: string) {
  const fd = openSync(target, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** The copy takes its final name only once it is whole and on disk, so a kill
 * or power loss never leaves a truncated file that counts as a recovery copy.
 * The unfinished name is fixed: the next attempt replaces what a kill left. */
function writeCopy(db: Database.Database, file: string, target: string) {
  const partial = `${file}.pre-migration.partial`, copy = path.join(partial, "copy");
  const discard = () => { for (const suffix of ["", "-journal"]) rmSync(partial + suffix, { recursive: true, force: true }); };
  discard();
  try {
    // A folder of its own keeps the copy private from its first byte. macOS' own SQLite, on which the packaged
    // app's engine runs, takes no target that is there, not even an empty one.
    mkdirSync(partial, { mode: 0o700 });
    // VACUUM INTO writes a consistent single-file copy, WAL contents included, and does not sync it.
    db.prepare("VACUUM INTO ?").run(copy);
    chmodSync(copy, 0o600);
    sync(copy, "r+");
    renameSync(copy, target);
  } finally {
    // What can't be removed now, the next attempt removes.
    try { discard(); } catch { /* The copy is whole, or the reason is on its way. */ }
  }
  if (process.platform !== "win32") sync(path.dirname(target), "r");
}

/** A pre-migration copy, or why none was made: an empty or current database
 * needs none; a schema this engine cannot identify is never assumed fresh.
 * `before`: the copies from before an unfinished update. A new version that fails is started several times, and only
 * the copy its first start made is what the update can put back, so that one is kept and none is removed. */
export function prepareMigrationBackup(db: Database.Database, file: string, latest: number, now = () => new Date(), before?: readonly string[]): MigrationBackup {
  if (file === ":memory:") return { outcome: "not-needed" };
  try {
    const schema = classifyDatabaseSchema(db, latest);
    if (schema.kind === "unrecognized") return { outcome: "unrecognized", reason: schema.reason, ...(schema.version === undefined ? {} : { version: schema.version }) };
    if (schema.kind === "empty" || schema.version >= latest) return { outcome: "not-needed" };
    const first = before && migrationBackups(file).find(copy => !before.includes(path.basename(copy)));
    if (first) return { outcome: "created", file: first };
    const applied = schema.version;
    const stamp = now().toISOString().replace(/[-:.]/g, "");
    const target = `${file}.pre-migration-v${applied}-${stamp}.bak`;
    if (existsSync(target)) throw new Error(`${target} already exists.`);
    writeCopy(db, file, target);
    if (before) return { outcome: "created", file: target };
    // A clock correction can give this migration's recovery copy the oldest timestamp.
    const previous = migrationBackups(file).filter(copy => path.basename(copy) !== path.basename(target));
    for (const old of previous.slice(0, -KEEP_PREVIOUS)) rmSync(old, { force: true });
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
