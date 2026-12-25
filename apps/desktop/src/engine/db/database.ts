// The engine owns this database; other surfaces reach its state through the bridge.

import type Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { openSqlite } from "./sqlite";
import { zerosDbPath } from "./paths";
import { latestSchemaVersion, runMigrations } from "./migrations";
import { backupBeforeMigrations, classifyDatabaseSchema, prepareMigrationBackup, type DatabaseSchema } from "./migration-backup";
import { restoreWorkspaceNumberFloor } from "./workspace-number-floor";

let db: Database.Database | null = null;
/** A handle whose close failed after a failed open: the writer may still be
 * open, so no further handle is admitted until it closes. */
let unclosed: Database.Database | null = null;
let pathOverride: string | null = null;
let runtimeHandoffSealed = false;

export function setZerosDbPathForTesting(p: string | null): void {
  pathOverride = p;
  runtimeHandoffSealed = false;
  if (unclosed) {
    try { unclosed.close(); } catch { /* best effort */ }
    unclosed = null;
  }
  if (db) {
    try {
      db.close();
    } catch {
      /* best effort */
    }
    db = null;
  }
}

export class MigrationBackupRequiredError extends Error {
  readonly code = "MIGRATION_BACKUP_FAILED";
}

export class UnsupportedDatabaseSchemaError extends Error {
  readonly code = "DATABASE_SCHEMA_UNSUPPORTED";
  /** A later version opened it, so an update opens it again. */
  constructor(message: string, readonly newer = false) { super(message); }
}

/** Opening failed and the handle then failed to close: the writer may still
 * be open. Carries both failures. */
export class DatabaseCloseUncertainError extends Error {
  readonly code = "DATABASE_CLOSE_UNCERTAIN";
  constructor(readonly openError: unknown, readonly closeError: unknown) {
    super(`The database failed to open (${message(openError)}) and then failed to close (${message(closeError)}).`, { cause: openError });
  }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function unsupportedSchema(schema: Extract<DatabaseSchema, { kind: "unrecognized" }>): UnsupportedDatabaseSchemaError {
  return new UnsupportedDatabaseSchemaError(
    schema.reason === "newer"
      ? `The database is at schema ${schema.version}, newer than this engine supports (${latestSchemaVersion()}).`
      : schema.reason === "invalid-version"
        ? "The database's migration record holds a version this engine cannot read, so it cannot be migrated safely."
        : "The database has tables but no migration record, so it cannot be migrated safely.",
    schema.reason === "newer",
  );
}

function admitSchema(handle: Database.Database) {
  const schema = classifyDatabaseSchema(handle, latestSchemaVersion());
  if (schema.kind === "unrecognized") throw unsupportedSchema(schema);
}

/** Reject a foreign database before registering a service or creating its
 * Keychain item. Writer admission repeats this check on its own handle. */
export function preflightZerosDb(): void {
  const file = zerosDbFile();
  if (!existsSync(file)) return;
  const handle = openSqlite(file, { readonly: true, fileMustExist: true });
  try { admitSchema(handle); }
  finally { handle.close(); }
}

export function openZerosDb(options: { requireMigrationBackup?: boolean; copiesBeforeUpdate?: readonly string[] } = {}): Database.Database {
  if (runtimeHandoffSealed) throw new Error("SQLite is sealed for runtime handoff");
  if (unclosed) throw new Error("An earlier database handle could not be closed; no new handle is opened until it is.");
  if (db) return db;
  const file = pathOverride ?? zerosDbPath();
  if (file !== ":memory:") {
    mkdirSync(path.dirname(file), { recursive: true });
  }
  const handle = openSqlite(file);
  try {
    // First of all, and nothing of it stays in the file: whatever holds the database for a moment is waited for.
    handle.pragma("busy_timeout = 5000");
    // Admission reads the schema before any persistent change such as WAL.
    admitSchema(handle);
    // WAL lets readers coexist with the writer; NORMAL can lose recent commits on a power loss.
    handle.pragma("journal_mode = WAL");
    handle.pragma("synchronous = NORMAL");
    handle.pragma("foreign_keys = ON");
    if (options.requireMigrationBackup) {
      const backup = prepareMigrationBackup(handle, file, latestSchemaVersion(), undefined, options.copiesBeforeUpdate);
      if (backup.outcome === "failed")
        throw new MigrationBackupRequiredError(`The database was not migrated because its backup failed: ${backup.error.message}`);
      if (backup.outcome === "unrecognized")
        throw unsupportedSchema({ kind: "unrecognized", reason: backup.reason, version: backup.version });
    } else {
      backupBeforeMigrations(handle, file, latestSchemaVersion());
    }
    runMigrations(handle);
    // A database recreated beside a surviving floor resumes its numbering.
    restoreWorkspaceNumberFloor(handle, file);
  } catch (error) {
    // An untracked handle would keep the writer open after ownership ends.
    try {
      handle.close();
    } catch (closeError) {
      unclosed = handle;
      throw new DatabaseCloseUncertainError(error, closeError);
    }
    throw error;
  }
  db = handle;
  return handle;
}

/** True while a handle is open, or one that failed to close may still be. */
export function isZerosDbOpen(): boolean {
  return db !== null || unclosed !== null;
}

export function zerosDbFile(): string {
  return pathOverride ?? zerosDbPath();
}

/** Closes the engine database and reports a failed close, leaving the handle
 * tracked: a host keeps its profile lock while the writer may still be open. */
export function closeZerosDbStrict(): void {
  if (unclosed) {
    unclosed.close();
    unclosed = null;
  }
  if (!db) return;
  db.close();
  db = null;
}

export function closeZerosDb(): void {
  if (db) {
    try {
      db.close();
    } catch {
      /* best effort */
    }
    db = null;
  }
}

export function isZerosDbSealedForRuntimeHandoff(): boolean {
  return runtimeHandoffSealed;
}

/** Call after draining work and flushing durable state. A failed close is not proof that the old engine released the writer. */
export function sealZerosDbForRuntimeHandoff(): void {
  if (runtimeHandoffSealed) return;
  if (db?.inTransaction) throw new Error("SQLite transaction blocks runtime handoff");
  db?.close();
  db = null;
  runtimeHandoffSealed = true;
}

/** Cancel only before the source fence is consumed. Reopen before restoring admission; retain the seal on failure. */
export function resumeZerosDbAfterRuntimeHandoff(): void {
  if (!runtimeHandoffSealed) return;
  runtimeHandoffSealed = false;
  try { openZerosDb(); }
  catch { runtimeHandoffSealed = true; throw new Error("SQLite runtime handoff could not resume"); }
}

export {
  zerosDataDir,
  zerosDbPath,
  zerosDesignWorkspacesRoot,
  zerosWorkspacesRoot,
} from "./paths";
export { latestSchemaVersion } from "./migrations";
