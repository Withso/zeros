import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openSqlite } from "../../db/sqlite";
import { hostMigrations } from "../host-db";

/** A host.db exactly as the first host schema left it: migration 1 only, with its ledger identity. */
export function hostDbAtVersion1(file: string, ledgerId = randomUUID(), createdAt = Date.now()): Database.Database {
  const db = openSqlite(file);
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  const [first] = hostMigrations();
  db.exec(first.sql);
  db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(first.version, first.name);
  db.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, ?)").run(ledgerId, createdAt);
  return db;
}

/**
 * Takes a host.db back to schema 4, as a host from before device keys left it:
 * host_controllers rebuilt with migration 3's definition (fixture rows only)
 * and no host_device_key or its intent. Device rows cannot exist at schema 4, so it refuses them.
 */
export function downgradeHostDbToVersion4(db: Database.Database): void {
  const device = db.prepare("SELECT COUNT(*) AS n FROM host_controllers WHERE credential_kind <> 'fixture'").get() as { n: number };
  if (device.n) throw new Error("A schema 4 host.db holds no device controllers.");
  const v3 = hostMigrations().find(m => m.version === 3)!;
  db.exec("BEGIN IMMEDIATE");
  db.exec(`
    DROP TRIGGER host_controllers_epoch; DROP TRIGGER host_controllers_identity_fixed; DROP TRIGGER host_controllers_revoked_final;
    DROP TRIGGER host_controllers_kept; DROP TRIGGER host_controllers_not_replaced; DROP INDEX host_controllers_device_key;
    ALTER TABLE host_controllers RENAME TO host_controllers_v5_old;
  `);
  db.exec(v3.sql);
  db.exec(`
    INSERT INTO host_controllers
      (controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at, expires_at, revoked_at)
      SELECT controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at, expires_at, revoked_at
      FROM host_controllers_v5_old;
    DROP TABLE host_controllers_v5_old;
    DROP TRIGGER host_device_key_intent_inserted; DROP TRIGGER host_device_key_intent_updated; DROP TRIGGER host_device_key_intent_deleted;
    DROP TRIGGER host_device_key_intended;
    DROP TABLE host_device_key_intent;
    DROP TRIGGER host_device_key_once; DROP TRIGGER host_device_key_fixed; DROP TRIGGER host_device_key_kept;
    DROP TABLE host_device_key;
    DELETE FROM schema_migrations WHERE version = 5;
  `);
  db.exec("COMMIT");
}
