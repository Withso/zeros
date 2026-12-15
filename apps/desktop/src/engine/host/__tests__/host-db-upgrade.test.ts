import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite } from "../../db/sqlite";
import { hostDeviceSigner, readHostDeviceKey, readHostDeviceKeyIntent, type HostKeyStore } from "../device-key-store";
import { generateDeviceKey } from "../device-keys";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb } from "../host-db";

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  for (const db of handles.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function file(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zhu-")));
  dirs.push(dir);
  return path.join(dir, "host.db");
}

/** A host.db that a build whose newest migration was `version` created and then left. */
function hostDbAt(target: string, version: number): void {
  const db = openSqlite(target);
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  for (const migration of hostMigrations().filter(m => m.version <= version)) {
    db.exec(migration.sql);
    db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
  }
  db.prepare("INSERT INTO host_ledger_identity (singleton, ledger_id, created_at) VALUES (1, ?, 1)").run(randomUUID());
  db.close();
}

function schema(db: Database.Database): Array<{ type: string; name: string; sql: string | null }> {
  return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY type, name").all() as never;
}

const memoryStore = (): HostKeyStore => {
  let key: ReturnType<typeof generateDeviceKey>["privateKey"] | null = null;
  return {
    kind: "fixture-file",
    load: () => key,
    create: next => {
      if (key) throw new Error("exists");
      return (key = next ?? generateDeviceKey().privateKey);
    },
  };
};

describe("host.db upgrades from every schema version", () => {
  const latest = latestHostSchemaVersion();
  const fresh = (() => {
    const target = file();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    const shape = schema(db);
    db.close();
    return shape;
  })();

  it.each(hostMigrations().map(m => m.version))("upgrades a schema %i host.db to the same shape a fresh host gets", version => {
    const target = file();
    hostDbAt(target, version);
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    expect((db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(latest);
    expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual(hostMigrations().map(m => ({ version: m.version })));
    expect(schema(db)).toEqual(fresh);
  });

  it("keeps a repository approved at schema 6 without a persistent identity, and fixed until it records one", () => {
    const target = file();
    hostDbAt(target, 6);
    const old = openSqlite(target);
    old.prepare("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES ('web', '/r', '/r/.git', '5', '9', 1)").run();
    old.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    expect(db.prepare("SELECT git_dev, volume_uuid, git_birth, retired_at FROM host_repositories").get())
      .toEqual({ git_dev: "5", volume_uuid: null, git_birth: null, retired_at: null });
    // The device number never changes; the persistent identity is recorded once, both parts together, well formed.
    expect(() => db.prepare("UPDATE host_repositories SET git_dev = '6'").run()).toThrow(/only changes by being retired/);
    expect(() => db.prepare("UPDATE host_repositories SET volume_uuid = '3F9B2366-0000-4000-8000-000000000001'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE host_repositories SET volume_uuid = '3f9b2366-0000-4000-8000-000000000001', git_birth = '7'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE host_repositories SET volume_uuid = '3F9B2366-0000-4000-8000-000000000001', git_birth = '7a'").run()).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE host_repositories SET volume_uuid = '3F9B2366-0000-4000-8000-000000000001', git_birth = ''").run()).toThrow(/CHECK/);
    db.prepare("UPDATE host_repositories SET volume_uuid = '3F9B2366-0000-4000-8000-000000000001', git_birth = '7'").run();
    expect(() => db.prepare("UPDATE host_repositories SET volume_uuid = '3F9B2366-0000-4000-8000-000000000002'").run()).toThrow(/only changes by being retired/);
    expect(() => db.prepare("UPDATE host_repositories SET git_birth = '8'").run()).toThrow(/only changes by being retired/);
    db.prepare("UPDATE host_repositories SET retired_at = 2").run();
    expect(() => db.prepare("UPDATE host_repositories SET retired_at = NULL").run()).toThrow(/only changes by being retired/);
  });

  it("gives the device key signer its intent table in the same migration that adds the device key", () => {
    // Whichever migration introduces host_device_key also introduces the
    // provisioning intent the signer writes first, so no merged revision has one without the other.
    const introducing = hostMigrations().filter(m => /CREATE TABLE host_device_key\b/.test(m.sql));
    expect(introducing).toHaveLength(1);
    expect(introducing[0].sql).toMatch(/CREATE TABLE host_device_key_intent\b/);
    const target = file();
    hostDbAt(target, introducing[0].version - 1);
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const signer = hostDeviceSigner(db, memoryStore());
    expect(readHostDeviceKeyIntent(db)).toBe(signer.publicKey);
    expect(readHostDeviceKey(db)).toBe(signer.publicKey);
  });
});
