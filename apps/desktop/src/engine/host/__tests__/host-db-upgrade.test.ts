import { randomToken } from "@zeros/protocol/relay/credentials";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { classifyDatabaseSchema } from "../../db/migration-backup";
import { openSqlite } from "../../db/sqlite";
import { hostDeviceSigner, readHostDeviceKey, readHostDeviceKeyIntent, type HostKeyStore } from "../device-key-store";
import { HostControllers } from "../controllers";
import { HostReceiptLedger } from "../receipt-ledger";
import { RelayRoutes } from "../relay-routes";
import { generateDeviceKey } from "../device-keys";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb, reserveRelayGeneration } from "../host-db";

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

function legacyDevice(db: Database.Database) {
  const identity = { hostId: randomUUID(), profileId: randomUUID() };
  const controllerId = randomUUID();
  const key = generateDeviceKey().signer.publicKey;
  db.prepare(`INSERT INTO host_controllers
    (controller_id, host_id, profile_id, credential_kind, device_key, display_name, grant_epoch, repositories, issued_at)
    VALUES (?, ?, ?, 'device', ?, 'Mac', 1, '{"web":["read"]}', 1)`).run(controllerId, identity.hostId, identity.profileId, key);
  return { identity, controllerId, key };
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

  it("keeps a paired device and its repository access after an interrupted schema 17 upgrade", () => {
    const target = file();
    hostDbAt(target, 17);
    const previous = openSqlite(target);
    const { identity, controllerId, key } = legacyDevice(previous);
    previous.exec(`CREATE TRIGGER interrupt_scope BEFORE INSERT ON schema_migrations WHEN NEW.version = 18
      BEGIN SELECT RAISE(ABORT, 'interrupted scope'); END;`);
    previous.close();
    expect(() => openHostStateDb(target, { bootId: randomUUID() })).toThrow("interrupted scope");
    const old = openSqlite(target);
    try {
      expect(old.prepare("SELECT * FROM host_controllers").get()).not.toHaveProperty("workspace_scope");
      old.exec("DROP TRIGGER interrupt_scope");
    } finally { old.close(); }
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const upgraded = new HostControllers(db, identity);
    expect(upgraded.byDeviceKey(key)).toMatchObject({ controllerId, epoch: 1, repositories: { web: ["read"] } });
    expect(upgraded.workspaceScope(controllerId)).toBe("repository");
  });

  it("gives no schema 18 grant the preparation permission, and keeps its receipts replayable", () => {
    const target = file();
    hostDbAt(target, 18);
    const previous = openSqlite(target);
    const { identity, controllerId, key } = legacyDevice(previous);
    const receipt = { operation: randomUUID(), boot: randomUUID() };
    previous.prepare(`INSERT INTO remote_receipts (operation_id, controller_id, host_id, profile_id, payload_digest, target_kind, repository_id,
      state, boot_id, accepted_at, recorded_at) VALUES (?, ?, ?, ?, ?, 'repository', 'web', 'accepted', ?, 1, 1)`)
      .run(receipt.operation, controllerId, identity.hostId, identity.profileId, "a".repeat(64), receipt.boot);
    previous.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const upgraded = new HostControllers(db, identity);
    expect(upgraded.byDeviceKey(key)).toEqual({ ...identity, controllerId, epoch: 1, repositories: { web: ["read"] }, issuedAt: 1 });
    expect(upgraded.list()[0]).not.toHaveProperty("preparation");
    expect(new HostReceiptLedger(db, randomUUID()).get(receipt.operation)).toMatchObject({ state: "unknown", target: { kind: "repository", repositoryId: "web" } });
    expect(db.prepare("SELECT folder FROM host_preparation_folder").all()).toEqual([]);
  });

  it("is refused, unchanged, by a host whose newest schema is 18", () => {
    const target = file();
    openHostStateDb(target, { bootId: randomUUID() }).close();
    const db = openSqlite(target, { readonly: true });
    handles.push(db);
    expect(latestHostSchemaVersion()).toBe(20);
    for (const older of [18, 19]) expect(classifyDatabaseSchema(db, older)).toMatchObject({ kind: "unrecognized", reason: "newer", version: 20 });
  });

  it("keeps a schema 19 device's permission and what it brought, and lets it change without a new epoch", () => {
    const target = file();
    hostDbAt(target, 19);
    const previous = openSqlite(target);
    const { identity, controllerId } = legacyDevice(previous);
    previous.exec(`UPDATE host_controllers SET grant_epoch = 2, preparation = '{"sources":["https://git.example/org"],"capabilities":["read","create-workspace"]}'`);
    previous.exec("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES ('app-1', '/r', '/r/.git', '1', '1', 1)");
    previous.prepare("INSERT INTO host_prepared_repositories VALUES (?, 'app-1', 1)").run(controllerId);
    previous.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const upgraded = new HostControllers(db, identity);
    expect(upgraded.grant(controllerId)).toMatchObject({ epoch: 2, repositories: { web: ["read"], "app-1": ["read", "create-workspace"] } });
    const terms = { sources: ["https://git.example/org", "https://git.example/team"], capabilities: ["read" as const, "create-workspace" as const] };
    expect(upgraded.allowPreparation(controllerId, terms)).toMatchObject({ epoch: 2, repositories: { "app-1": ["read", "create-workspace"] } });
    expect(upgraded.withdrawPreparation(controllerId)).toEqual({ ...identity, controllerId, epoch: 2, repositories: { web: ["read"] }, issuedAt: 1 });
  });

  it("keeps schema 9 routes usable until a new pass is presented and never changes their generation", () => {
    const target = file();
    hostDbAt(target, 9);
    const old = openSqlite(target);
    const { controllerId } = legacyDevice(old);
    const insert = old.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id)
      VALUES ('room', ?, ?, 500, ?)`);
    for (const scope of ["session", "reentry"]) insert.run(scope, scope, controllerId);
    old.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const routes = new RelayRoutes(db, "room", new Uint8Array(32), {
      async issue() { throw new Error("unexpected issue"); },
      async revoke() { throw new Error("unexpected revoke"); },
    }, () => 10);
    routes.acknowledged(controllerId, "session", []);
    expect(routes.find("reentry")?.issue_set).toBe(0);
    expect(() => db.prepare("UPDATE host_relay_routes SET issue_set = 1").run()).toThrow(/generations/);
    db.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id, issue_set)
      VALUES ('room', 'next', 'session', 500, ?, 1)`).run(controllerId);
    expect(routes.find("session")).toBeDefined();
    routes.acknowledged(controllerId, "next", []);
    expect(routes.find("session")).toBeUndefined();
    expect(routes.find("reentry")).toBeUndefined();
    expect(routes.find("next")?.issue_set).toBe(1);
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

  it("keeps every schema 7 transcript row, gap and open turn through the rebuild that admits refusals, with the same protections", () => {
    const target = file();
    hostDbAt(target, 7);
    const old = openSqlite(target);
    const triggers = () => old.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'host_transcript' ORDER BY name").all();
    const before = triggers();
    expect(before.map(row => (row as { name: string }).name)).toEqual(["host_transcript_appended", "host_transcript_fixed", "host_transcript_kept"]);
    const insert = old.prepare(`INSERT INTO host_transcript (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run("w1", 1, "c1", 1, "t1", "user", "go", 10);
    insert.run("w1", 1, "c1", 2, "t1", "text", "Looking.", 11);
    insert.run("w1", 1, "c1", 3, "t1", "gap", "2", 12);
    insert.run("w1", 1, "c1", 4, "t1", "done", "end_turn", 13);
    insert.run("w1", 2, "c2", 1, "t2", "user", "again", 14);
    expect(() => insert.run("w1", 2, "c2", 2, "t2", "refused", "edit", 15)).toThrow(/CHECK/);
    // A turn an earlier run left open: the next start records its gap, in the rebuilt table.
    old.prepare("INSERT INTO host_transcript_turns (turn_id, workspace_id, binding_generation, chat_id, unrecorded, opened_at) VALUES ('t2', 'w1', 2, 'c2', 3, 14)").run();
    const rows = old.prepare("SELECT * FROM host_transcript ORDER BY workspace_id, chat_id, seq").all();
    old.close();

    const db = openHostStateDb(target, { bootId: randomUUID(), now: () => 99 });
    handles.push(db);
    expect(db.prepare("SELECT * FROM host_transcript ORDER BY workspace_id, chat_id, seq").all()).toEqual([
      ...rows,
      { workspace_id: "w1", binding_generation: 2, chat_id: "c2", seq: 2, turn_id: "t2", kind: "gap", body: "3", recorded_at: 99 },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM host_transcript_turns").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'host_transcript' ORDER BY name").all()).toEqual(before);
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'host_transcript'").get()).toEqual({ sql: expect.stringMatching(/WITHOUT ROWID$/) });
    expect(db.prepare("SELECT name FROM pragma_index_list('host_transcript') WHERE origin = 'pk'").all()).toHaveLength(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'host_transcript_v8'").all()).toEqual([]);

    const append = db.prepare(`INSERT INTO host_transcript (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
      VALUES ('w1', 2, 'c2', ?, 't3', ?, ?, 100)`);
    append.run(3, "refused", "edit");
    expect(() => append.run(4, "denied", "edit")).toThrow(/CHECK/);
    expect(() => append.run(3, "text", "again")).toThrow(/only grows at its end/);
    expect(() => db.prepare("UPDATE host_transcript SET body = 'x' WHERE seq = 3 AND chat_id = 'c2'").run()).toThrow(/cannot change/);
    expect(() => db.prepare("DELETE FROM host_transcript").run()).toThrow(/cannot be removed/);
  });

  it("admits a refusal row only for Edit, and leaves every other kind's body free", () => {
    const db = openHostStateDb(file(), { bootId: randomUUID(), now: () => 1 });
    handles.push(db);
    const append = db.prepare(`INSERT INTO host_transcript (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at)
      VALUES ('w1', 1, 'c1', ?, 't1', ?, ?, 1)`);
    for (const body of ["run-agent", "terminal", "Edit", "edit ", ""]) expect(() => append.run(1, "refused", body), body).toThrow(/CHECK/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM host_transcript").get()).toEqual({ n: 0 });
    append.run(1, "refused", "edit");
    append.run(2, "text", "run-agent");
    append.run(3, "done", "end_turn");
    expect(db.prepare("SELECT kind, body FROM host_transcript ORDER BY seq").all()).toEqual([
      { kind: "refused", body: "edit" }, { kind: "text", body: "run-agent" }, { kind: "done", body: "end_turn" },
    ]);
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

describe("host Relay key generations", () => {
  const room = { environment: "dev", roomId: randomToken(16) } as const;
  it("keeps the high-water mark on disk, including a reserved but unpublished rotation", () => {
    const target = file();
    hostDbAt(target, 10);
    const open = () => {
      const db = openHostStateDb(target, { bootId: randomUUID() });
      handles.push(db);
      return db;
    };
    const db = open();
    expect(reserveRelayGeneration(db, room, 100)).toBe(1);
    expect(reserveRelayGeneration(db, room, 101)).toBe(2);
    db.close();
    const next = open();
    expect(() => reserveRelayGeneration(next, room, 100)).toThrow();
    expect(reserveRelayGeneration(next, room, 101)).toBe(3);
    expect(reserveRelayGeneration(next, { ...room, environment: "staging" }, 101)).toBe(1);
    expect(reserveRelayGeneration(next, { ...room, roomId: randomToken(16) }, 101)).toBe(1);
  });

  it("never wraps or publishes from a transaction that could still roll back", () => {
    const db = openHostStateDb(file(), { bootId: randomUUID() });
    handles.push(db);
    expect(() => db.transaction(() => reserveRelayGeneration(db, room, 10))()).toThrow();
    db.prepare("INSERT INTO host_relay_generations VALUES (?, ?, 4294967295, 1)").run(room.environment, room.roomId);
    expect(() => reserveRelayGeneration(db, room, 10)).toThrow();
  });
});
