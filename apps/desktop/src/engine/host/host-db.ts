// Host-only state (operation receipts, workspace bindings) lives in its own
// database so the desktop's zeros.db schema and migration chain never change.

import type Database from "better-sqlite3";
import { DatabaseCloseUncertainError, MigrationBackupRequiredError, UnsupportedDatabaseSchemaError } from "../db/database";
import { classifyDatabaseSchema, prepareMigrationBackup, type DatabaseSchema } from "../db/migration-backup";
import { openSqlite } from "../db/sqlite";

interface HostMigration {
  version: number;
  name: string;
  sql: string;
}

const HOST_MIGRATIONS: readonly HostMigration[] = [
  {
    version: 1,
    name: "remote receipts and workspace bindings",
    sql: `
      CREATE TABLE remote_receipts (
        operation_id        TEXT PRIMARY KEY,
        controller_id       TEXT NOT NULL,
        host_id             TEXT NOT NULL,
        profile_id          TEXT NOT NULL,
        payload_digest      TEXT NOT NULL,
        target_kind         TEXT NOT NULL CHECK (target_kind IN ('workspace', 'repository')),
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT,
        binding_generation  INTEGER,
        state               TEXT NOT NULL CHECK (state IN ('accepted', 'succeeded', 'failed', 'unknown')),
        boot_id             TEXT NOT NULL,
        outcome             TEXT,
        accepted_at         INTEGER NOT NULL,
        recorded_at         INTEGER NOT NULL,
        CHECK ((target_kind = 'workspace') = (native_workspace_id IS NOT NULL AND binding_generation IS NOT NULL))
      );
      CREATE INDEX remote_receipts_open ON remote_receipts (state, boot_id);
      CREATE TRIGGER remote_receipts_identity_immutable
        BEFORE UPDATE OF operation_id, controller_id, host_id, profile_id, payload_digest, target_kind,
          repository_id, native_workspace_id, binding_generation, boot_id, accepted_at ON remote_receipts
        BEGIN SELECT RAISE(ABORT, 'A remote receipt''s identity cannot change'); END;
      CREATE TRIGGER remote_receipts_final
        BEFORE UPDATE OF state ON remote_receipts
        WHEN OLD.state <> 'accepted'
        BEGIN SELECT RAISE(ABORT, 'A settled remote receipt cannot change'); END;
      CREATE TABLE remote_workspace_bindings (
        workspace_id        TEXT PRIMARY KEY,
        host_id             TEXT NOT NULL,
        profile_id          TEXT NOT NULL,
        repository_id       TEXT NOT NULL,
        native_workspace_id TEXT NOT NULL UNIQUE,
        generation          INTEGER NOT NULL CHECK (generation > 0),
        created_at          INTEGER NOT NULL,
        updated_at          INTEGER NOT NULL
      );
      CREATE TRIGGER remote_workspace_bindings_generation
        BEFORE UPDATE ON remote_workspace_bindings
        WHEN NEW.workspace_id <> OLD.workspace_id OR NEW.host_id <> OLD.host_id OR NEW.profile_id <> OLD.profile_id
          OR NEW.generation <> OLD.generation + 1
        BEGIN SELECT RAISE(ABORT, 'A workspace binding changes only by a new generation'); END;
    `,
  },
];

export function latestHostSchemaVersion(): number {
  return HOST_MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
}

function runHostMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const applied = (db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null }).v ?? 0;
  for (const migration of HOST_MIGRATIONS.filter(m => m.version > applied).sort((a, b) => a.version - b.version)) {
    withImmediate(db, () => {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
    });
  }
}

/** One short write transaction. BEGIN IMMEDIATE takes the writer up front, so
 * a read-then-insert cannot interleave with another process's claim. */
export function withImmediate<T>(db: Database.Database, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the original failure is the one to report */ }
    throw error;
  }
}

/** Receipts an earlier host run claimed and never settled. That run may have
 * started the work, so they become `unknown` rather than being run again. */
export function recoverInterruptedReceipts(db: Database.Database, bootId: string, now: number): number {
  return withImmediate(db, () =>
    db.prepare("UPDATE remote_receipts SET state = 'unknown', recorded_at = ? WHERE state = 'accepted' AND boot_id <> ?")
      .run(now, bootId).changes);
}

function unsupportedHostSchema(schema: Extract<DatabaseSchema, { kind: "unrecognized" }>, latest: number): UnsupportedDatabaseSchemaError {
  return new UnsupportedDatabaseSchemaError(
    schema.reason === "newer"
      ? `The host database is at schema ${schema.version}, newer than this engine supports (${latest}).`
      : schema.reason === "invalid-version"
        ? "The host database's migration record holds a version this engine cannot read, so it cannot be migrated safely."
        : "The host database has tables but no migration record, so it cannot be migrated safely.",
  );
}

/**
 * Opens the host database with the same rules as a host's zeros.db: the
 * schema is admitted before any journal change, and a schema this engine
 * cannot identify, or a required backup that fails, stops before any
 * migration. Interrupted receipts from earlier runs are recovered before the
 * handle is returned. A handle that fails to open and then to close is
 * reported as uncertain, so the caller keeps the profile owned.
 */
export function openHostStateDb(
  file: string,
  { bootId, now = Date.now, open = openSqlite }: { bootId: string; now?: () => number; open?: typeof openSqlite },
): Database.Database {
  const handle = open(file);
  try {
    const latest = latestHostSchemaVersion();
    const schema = classifyDatabaseSchema(handle, latest);
    if (schema.kind === "unrecognized") throw unsupportedHostSchema(schema, latest);
    handle.pragma("journal_mode = WAL");
    // A receipt must survive a power loss once claimed, or a retry could run the work twice.
    handle.pragma("synchronous = FULL");
    handle.pragma("foreign_keys = ON");
    handle.pragma("busy_timeout = 5000");
    const backup = prepareMigrationBackup(handle, file, latest);
    if (backup.outcome === "failed")
      throw new MigrationBackupRequiredError(`The host database was not migrated because its backup failed: ${backup.error.message}`);
    if (backup.outcome === "unrecognized") throw unsupportedHostSchema({ kind: "unrecognized", reason: backup.reason, version: backup.version }, latest);
    runHostMigrations(handle);
    recoverInterruptedReceipts(handle, bootId, now());
  } catch (error) {
    try {
      handle.close();
    } catch (closeError) {
      throw new DatabaseCloseUncertainError(error, closeError);
    }
    throw error;
  }
  return handle;
}
