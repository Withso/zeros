import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import type { KeyObject } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite } from "../../db/sqlite";
import { HostControllers } from "../controllers";
import { execFileSync } from "node:child_process";
import { vi } from "vitest";
import { FixtureFileKeyStore, HostDeviceKeyError, hostDeviceSigner, markHostFixtureProfile, readHostDeviceKey, type HostKeyStore } from "../device-key-store";
import { deviceSigner, generateDeviceKey } from "../device-keys";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb } from "../host-db";
import { downgradeHostDbToVersion4 } from "./host-db-fixtures";

const HOST = "00000000-0000-4000-8000-000000000001";
const PROFILE = "00000000-0000-4000-8000-000000000002";
const BOOT = "00000000-0000-4000-8000-000000000009";
const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  for (const db of handles.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zdk-")));
  dirs.push(dir);
  return dir;
}
/** A state directory a test harness marked as a fixture profile. */
function fixtureDir(): string {
  const dir = tempDir();
  markHostFixtureProfile(dir);
  return dir;
}
function open(file: string, options: Partial<Parameters<typeof openHostStateDb>[1]> = {}) {
  const db = openHostStateDb(file, { bootId: BOOT, ...options });
  handles.push(db);
  return db;
}
/** A store that counts how often a key is created, so a test can prove none was. */
function counting(inner: HostKeyStore): HostKeyStore & { created: number } {
  const store = { kind: inner.kind, created: 0, load: () => inner.load(), create: () => { store.created += 1; return inner.create(); } };
  return store;
}
const memory = (initial: KeyObject | null = null): HostKeyStore => {
  let key = initial;
  return {
    kind: "fixture-file",
    load: () => key,
    create: () => {
      if (key) throw new Error("exists");
      return (key = generateDeviceKey().privateKey);
    },
  };
};

describe("fixture device key store", () => {
  it("creates a private 0600 key once and never overwrites it", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    expect(store.load()).toBeNull();
    const key = store.create();
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(deviceSigner(store.load()!).publicKey).toBe(deviceSigner(key).publicKey);
    expect(() => store.create()).toThrow(/EEXIST/);
    expect(deviceSigner(store.load()!).publicKey).toBe(deviceSigner(key).publicKey);
  });

  it("refuses a key file readable by others, a link, or one with a second name", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    store.create();
    fs.chmodSync(store.file, 0o640);
    expect(() => store.load()).toThrow(HostDeviceKeyError);
    fs.chmodSync(store.file, 0o600);
    fs.linkSync(store.file, path.join(dir, "second-name"));
    expect(() => store.load()).toThrow(/private 0600 file/);
    fs.rmSync(path.join(dir, "second-name"));
    const elsewhere = tempDir();
    fs.renameSync(store.file, path.join(elsewhere, "real.pem"));
    fs.symlinkSync(path.join(elsewhere, "real.pem"), store.file);
    expect(() => store.load()).toThrow(/opened safely/);
  });
});

describe("fixture device key store boundary and durability", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("exists only in a source build and a profile a harness marked as a fixture", () => {
    expect(() => new FixtureFileKeyStore(tempDir())).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_FIXTURE_ONLY" }));
    const dir = fixtureDir();
    expect(() => new FixtureFileKeyStore(dir)).not.toThrow();
    vi.stubGlobal("__ZEROS_HOST_FIXTURE_KEYS_BAKED__", false);
    expect(() => new FixtureFileKeyStore(dir)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_FIXTURE_ONLY" }));
  });

  it("does not accept a marker that is a link or readable by others", () => {
    const dir = tempDir();
    const elsewhere = fixtureDir();
    fs.symlinkSync(path.join(elsewhere, "fixture-profile"), path.join(dir, "fixture-profile"));
    expect(() => new FixtureFileKeyStore(dir)).toThrow(/marked as fixtures/);
    const open = fixtureDir();
    fs.chmodSync(path.join(open, "fixture-profile"), 0o644);
    expect(() => new FixtureFileKeyStore(open)).toThrow(/marked as fixtures/);
  });

  it("refuses a FIFO in place of the key without blocking", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    execFileSync("mkfifo", ["-m", "600", store.file]);
    expect(() => store.load()).toThrow(/private 0600 file/);
  });

  it("refuses an incomplete or unreadable key and never replaces it", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    const pem = (store.create().export({ format: "pem", type: "pkcs8" }) as string);
    fs.writeFileSync(store.file, pem.slice(0, 40));
    expect(() => store.load()).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNREADABLE" }));
    const db = open(path.join(tempDir(), "host.db"));
    expect(() => hostDeviceSigner(db, store)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNREADABLE" }));
    expect(fs.readFileSync(store.file, "utf8")).toBe(pem.slice(0, 40));
    expect(readHostDeviceKey(db)).toBeNull();
    fs.chmodSync(store.file, 0o000);
    if (process.getuid?.() !== 0) expect(() => store.load()).toThrow(HostDeviceKeyError);
  });

  it("finishes or restarts a provisioning a crash interrupted, and records only a complete key", () => {
    const dir = fixtureDir();
    const db = open(path.join(tempDir(), "host.db"));
    // Crash after the key was written under its temporary name: nothing is published or recorded.
    const early = new FixtureFileKeyStore(dir, { fault: step => { if (step === "partial-written") throw new Error("power lost"); } });
    expect(() => hostDeviceSigner(db, early)).toThrow(/power lost/);
    expect(early.load()).toBeNull();
    expect(readHostDeviceKey(db)).toBeNull();
    // Crash after publishing, before the temporary name went: the next start adopts the published key.
    const late = new FixtureFileKeyStore(dir, { fault: step => { if (step === "published") throw new Error("power lost"); } });
    expect(() => hostDeviceSigner(db, late)).toThrow(/power lost/);
    expect(readHostDeviceKey(db)).toBeNull();
    const store = new FixtureFileKeyStore(dir);
    const published = deviceSigner(store.load()!).publicKey;
    expect(fs.existsSync(`${store.file}.partial`)).toBe(false);
    expect(fs.statSync(store.file).nlink).toBe(1);
    expect(hostDeviceSigner(db, store).publicKey).toBe(published);
    expect(readHostDeviceKey(db)).toBe(published);
  });
});

describe("host device key", () => {
  it("is created and recorded once, then must match on every start", () => {
    const db = open(path.join(tempDir(), "host.db"));
    const store = counting(memory());
    const first = hostDeviceSigner(db, store);
    expect(readHostDeviceKey(db)).toBe(first.publicKey);
    expect(hostDeviceSigner(db, store).publicKey).toBe(first.publicKey);
    expect(store.created).toBe(1);
    expect(() => db.prepare("UPDATE host_device_key SET host_key = ?").run(generateDeviceKey().signer.publicKey)).toThrow(/cannot change/);
    expect(() => db.prepare("DELETE FROM host_device_key").run()).toThrow(/cannot be removed/);
  });

  it("blocks admission on a missing or different key and never regenerates it", () => {
    const db = open(path.join(tempDir(), "host.db"));
    const recorded = hostDeviceSigner(db, memory()).publicKey;
    const missing = counting(memory());
    expect(() => hostDeviceSigner(db, missing)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_MISSING" }));
    const other = counting(memory(generateDeviceKey().privateKey));
    expect(() => hostDeviceSigner(db, other)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_MISMATCH" }));
    expect(missing.created + other.created).toBe(0);
    expect(readHostDeviceKey(db)).toBe(recorded);
  });

  it("adopts a key whose provisioning was interrupted before host.db recorded it", () => {
    const db = open(path.join(tempDir(), "host.db"));
    const stored = generateDeviceKey().privateKey;
    const store = counting(memory(stored));
    expect(hostDeviceSigner(db, store).publicKey).toBe(deviceSigner(stored).publicKey);
    expect(store.created).toBe(0);
    expect(readHostDeviceKey(db)).toBe(deviceSigner(stored).publicKey);
  });
});

describe("host.db schema 5", () => {
  const insert = (db: Database.Database, row: Record<string, unknown>) => db.prepare(`INSERT INTO host_controllers
    (controller_id, host_id, profile_id, credential_kind, secret_hash, device_key, display_name, grant_epoch, repositories, issued_at, expires_at, revoked_at)
    VALUES (@controller_id, @host_id, @profile_id, @credential_kind, @secret_hash, @device_key, @display_name, 1, '{"web":["read"]}', 1, NULL, NULL)`)
    .run({ host_id: HOST, profile_id: PROFILE, secret_hash: null, device_key: null, display_name: null, ...row });
  const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

  it("ties each credential kind to its own fields and keeps device keys unique, fixed and final", () => {
    const db = open(path.join(tempDir(), "host.db"));
    expect(latestHostSchemaVersion()).toBe(5);
    const key = generateDeviceKey().signer.publicKey;
    const hash = "a".repeat(64);
    expect(() => insert(db, { controller_id: id(10), credential_kind: "device", device_key: key })).toThrow(/CHECK/);
    expect(() => insert(db, { controller_id: id(10), credential_kind: "device", device_key: key, display_name: "M", secret_hash: hash })).toThrow(/CHECK/);
    expect(() => insert(db, { controller_id: id(10), credential_kind: "fixture", secret_hash: hash, device_key: key })).toThrow(/CHECK/);
    expect(() => insert(db, { controller_id: id(10), credential_kind: "device", device_key: "short", display_name: "M" })).toThrow(/CHECK/);
    insert(db, { controller_id: id(10), credential_kind: "device", device_key: key, display_name: "M" });
    expect(() => insert(db, { controller_id: id(11), credential_kind: "device", device_key: key, display_name: "N" })).toThrow(/cannot be replaced/);
    for (const column of ["device_key", "display_name", "credential_kind"])
      expect(() => db.prepare(`UPDATE host_controllers SET ${column} = ?, grant_epoch = 2 WHERE controller_id = ?`)
        .run(column === "device_key" ? generateDeviceKey().signer.publicKey : column === "display_name" ? "Other" : "fixture", id(10)))
        .toThrow(/cannot change/);
    db.prepare("UPDATE host_controllers SET grant_epoch = 2, revoked_at = 5 WHERE controller_id = ?").run(id(10));
    expect(() => db.prepare("UPDATE host_controllers SET grant_epoch = 3, revoked_at = NULL WHERE controller_id = ?").run(id(10))).toThrow(/stays revoked/);
    expect(() => db.prepare("DELETE FROM host_controllers").run()).toThrow(/never removed/);
    expect(() => db.prepare("UPDATE host_controllers SET grant_epoch = 5 WHERE controller_id = ?").run(id(10))).toThrow();
    // Fixture credentials never authenticate a device row.
    const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE });
    expect(controllers.authenticate(id(10), "x".repeat(43))).toBeUndefined();
    expect(controllers.deviceKey(id(10))).toBe(key);
  });

  it("never lets a device key be reissued under another controller id, even by REPLACE on a plain connection", () => {
    const file = path.join(tempDir(), "host.db");
    open(file).close();
    const plain = openSqlite(file);
    try {
      expect(plain.pragma("recursive_triggers", { simple: true })).toBe(0);
      const key = generateDeviceKey().signer.publicKey;
      insert(plain, { controller_id: id(20), credential_kind: "device", device_key: key, display_name: "M" });
      plain.prepare("UPDATE host_controllers SET grant_epoch = 2, revoked_at = 5 WHERE controller_id = ?").run(id(20));
      const rows = () => plain.prepare("SELECT * FROM host_controllers ORDER BY controller_id").all();
      const before = rows();
      for (const verb of ["INSERT OR REPLACE", "REPLACE"])
        expect(() => plain.prepare(`${verb} INTO host_controllers
          (controller_id, host_id, profile_id, credential_kind, secret_hash, device_key, display_name, grant_epoch, repositories, issued_at, expires_at, revoked_at)
          VALUES (?, ?, ?, 'device', NULL, ?, 'Thief', 1, '{"web":["read"]}', 9, NULL, NULL)`).run(id(21), HOST, PROFILE, key))
          .toThrow(/cannot be replaced/);
      expect(() => plain.prepare("UPDATE OR REPLACE host_controllers SET device_key = ?, grant_epoch = 3 WHERE controller_id = ?").run(key, id(20)))
        .toThrow();
      // The revoked registration stays exactly as it was.
      expect(rows()).toEqual(before);
      expect(before).toMatchObject([{ controller_id: id(20), device_key: key, revoked_at: 5, grant_epoch: 2 }]);
    } finally {
      plain.close();
    }
  });

  it("rolls an interrupted migration back to schema 4 with every row intact, and completes it on the next start", () => {
    const file = path.join(tempDir(), "host.db");
    const first = open(file);
    const controllers = new HostControllers(first, { hostId: HOST, profileId: PROFILE });
    const kept = controllers.issue({ repositories: { web: ["read"] } });
    const revoked = controllers.issue({ repositories: { web: ["read", "run-agent"] } });
    controllers.revoke(revoked.controllerId);
    downgradeHostDbToVersion4(first);
    const before = first.prepare("SELECT * FROM host_controllers ORDER BY controller_id").all();
    first.close();

    // The migration fails right after the old table was dropped, inside its transaction.
    const v5 = hostMigrations().find(m => m.version === 5)!;
    const crash = (f: string) => {
      const db = openSqlite(f);
      const exec = db.exec.bind(db);
      db.exec = ((sql: string) => {
        if (sql === v5.sql) {
          exec(sql.slice(0, sql.indexOf("ALTER TABLE host_controllers_v5")));
          throw new Error("power lost");
        }
        return exec(sql);
      }) as typeof db.exec;
      return db;
    };
    expect(() => openHostStateDb(file, { bootId: BOOT, open: crash })).toThrow(/power lost/);
    const check = openSqlite(file);
    expect((check.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(4);
    expect(check.prepare("SELECT * FROM host_controllers ORDER BY controller_id").all()).toEqual(before);
    expect(check.prepare("SELECT name FROM sqlite_master WHERE name IN ('host_controllers_v5', 'host_device_key')").all()).toEqual([]);
    check.close();

    const again = open(file);
    expect((again.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(5);
    const reopened = new HostControllers(again, { hostId: HOST, profileId: PROFILE });
    expect(reopened.authenticate(kept.controllerId, kept.secret)).toMatchObject({ controllerId: kept.controllerId, epoch: 1 });
    expect(reopened.record(revoked.controllerId)).toMatchObject({ epoch: 2, revokedAt: expect.any(Number) });
    expect(reopened.authenticate(revoked.controllerId, revoked.secret)).toBeUndefined();
    expect(() => again.prepare("UPDATE host_controllers SET secret_hash = ?, grant_epoch = 2 WHERE controller_id = ?").run("b".repeat(64), kept.controllerId))
      .toThrow(/cannot change/);
  });
});
