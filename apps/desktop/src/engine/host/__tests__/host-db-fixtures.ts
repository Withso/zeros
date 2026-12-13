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
