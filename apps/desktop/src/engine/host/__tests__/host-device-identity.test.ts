import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite } from "../../db/sqlite";
import { HostControllers } from "../controllers";
import { execFileSync, spawnSync } from "node:child_process";
import { vi } from "vitest";
import { FixtureFileKeyStore, HostDeviceKeyError, hostDeviceSigner, markHostFixtureProfile, readHostDeviceKey, readHostDeviceKeyIntent, type HostKeyStore } from "../device-key-store";
import { deviceSigner, generateDeviceKey } from "../device-keys";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb } from "../host-db";
import { HostFixtureEdits, HostTranscript } from "../transcript";
import { downgradeHostDbToVersion4 } from "./host-db-fixtures";
import type { RemoteAgentUpdate } from "@zeros/protocol/remote-agents";
import { posixOnly } from "./profile-fixtures";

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
  const store = { kind: inner.kind, created: 0, load: () => inner.load(), create: (key?: KeyObject) => { store.created += 1; return inner.create(key); } };
  return store;
}
const memory = (initial: KeyObject | null = null): HostKeyStore => {
  let key = initial;
  return {
    kind: "fixture-file",
    load: () => key,
    create: (next?: KeyObject) => {
      if (key) throw new Error("exists");
      return (key = next ?? generateDeviceKey().privateKey);
    },
  };
};

describe("fixture device key store", () => {
  posixOnly("creates a private 0600 key once and never overwrites it", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    expect(store.load()).toBeNull();
    const key = store.create();
    expect(fs.statSync(store.file).mode & 0o777).toBe(0o600);
    expect(deviceSigner(store.load()!).publicKey).toBe(deviceSigner(key).publicKey);
    expect(() => store.create()).toThrow(/EEXIST/);
    expect(deviceSigner(store.load()!).publicKey).toBe(deviceSigner(key).publicKey);
  });

  posixOnly("refuses a key file readable by others, a link, or one with a second name", () => {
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

  posixOnly("exists only in a source build and a profile a harness marked as a fixture", () => {
    expect(() => new FixtureFileKeyStore(tempDir())).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_FIXTURE_ONLY" }));
    const dir = fixtureDir();
    expect(() => new FixtureFileKeyStore(dir)).not.toThrow();
    vi.stubGlobal("__ZEROS_HOST_FIXTURE_KEYS_BAKED__", false);
    expect(() => new FixtureFileKeyStore(dir)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_FIXTURE_ONLY" }));
  });

  posixOnly("does not accept a marker that is a link or readable by others", () => {
    const dir = tempDir();
    const elsewhere = fixtureDir();
    fs.symlinkSync(path.join(elsewhere, "fixture-profile"), path.join(dir, "fixture-profile"));
    expect(() => new FixtureFileKeyStore(dir)).toThrow(/marked as fixtures/);
    const open = fixtureDir();
    fs.chmodSync(path.join(open, "fixture-profile"), 0o644);
    expect(() => new FixtureFileKeyStore(open)).toThrow(/marked as fixtures/);
  });

  posixOnly("refuses a FIFO in place of the key without blocking", () => {
    const dir = fixtureDir();
    const store = new FixtureFileKeyStore(dir);
    execFileSync("mkfifo", ["-m", "600", store.file]);
    expect(() => store.load()).toThrow(/private 0600 file/);
  });

  posixOnly("refuses an incomplete or unreadable key and never replaces it", () => {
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

  posixOnly("creates its temporary key file exclusively and leaves an existing file, link or FIFO untouched", () => {
    const outside = tempDir();
    const cases: Array<[string, (temp: string) => () => void]> = [
      ["a readable file", temp => {
        fs.writeFileSync(temp, "not a key", { mode: 0o644 });
        return () => expect(fs.readFileSync(temp, "utf8")).toBe("not a key");
      }],
      ["an empty private file", temp => {
        fs.writeFileSync(temp, "", { mode: 0o600 });
        return () => expect(fs.readFileSync(temp, "utf8")).toBe("");
      }],
      ["a link to an empty private file elsewhere", temp => {
        const target = path.join(outside, "target");
        fs.writeFileSync(target, "", { mode: 0o600 });
        fs.symlinkSync(target, temp);
        return () => expect(fs.readFileSync(target, "utf8")).toBe("");
      }],
    ];
    for (const [, plant] of cases) {
      const dir = fixtureDir();
      const store = new FixtureFileKeyStore(dir, { tempName: () => "planted" });
      const unchanged = plant(path.join(dir, "fixture-device-key.pem.partial-planted"));
      expect(() => store.create()).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNSAFE" }));
      unchanged();
      expect(store.load()).toBeNull();
      const db = open(path.join(tempDir(), "host.db"));
      expect(() => hostDeviceSigner(db, store)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNSAFE" }));
      expect(readHostDeviceKey(db)).toBeNull();
    }
  });

  posixOnly("refuses a FIFO at the temporary or published name in a process that never blocks", () => {
    const child = path.join(__dirname, "fixtures", "key-store-child.ts");
    const run = (dir: string, op: "create" | "load") => spawnSync(process.execPath, ["--import", "tsx", child, dir, "planted", op], {
      cwd: path.resolve(__dirname, "../../../../../.."), encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    });
    const tempFifo = fixtureDir();
    execFileSync("mkfifo", ["-m", "600", path.join(tempFifo, "fixture-device-key.pem.partial-planted")]);
    const created = run(tempFifo, "create");
    expect(created.signal).toBeNull();
    expect(created.stdout.trim()).toBe("refused HOST_DEVICE_KEY_UNSAFE");
    expect(fs.readdirSync(tempFifo).filter(name => name.startsWith("fixture-device-key.pem") && !name.endsWith("planted"))).toEqual([]);
    const keyFifo = fixtureDir();
    execFileSync("mkfifo", ["-m", "600", path.join(keyFifo, "fixture-device-key.pem")]);
    const loaded = run(keyFifo, "load");
    expect(loaded.signal).toBeNull();
    expect(loaded.stdout.trim()).toBe("refused HOST_DEVICE_KEY_UNSAFE");
  }, 60_000);

  posixOnly("refuses to return a key whose published file is not the one it wrote", () => {
    const dir = fixtureDir();
    const other = new FixtureFileKeyStore(fixtureDir()).create().export({ format: "pem", type: "pkcs8" }) as string;
    const store = new FixtureFileKeyStore(dir, {
      fault: step => {
        if (step !== "published") return;
        // Something replaces the published key between the link and the read-back.
        fs.rmSync(store.file);
        fs.writeFileSync(store.file, other, { mode: 0o600 });
      },
    });
    const file = path.join(tempDir(), "host.db");
    const db = open(file);
    expect(() => hostDeviceSigner(db, store)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNSAFE" }));
    expect(readHostDeviceKey(db)).toBeNull();
    const intended = readHostDeviceKeyIntent(db);
    expect(intended).not.toBeNull();
    expect(intended).not.toBe(deviceSigner(createPrivateKey(other)).publicKey);
    db.close();
    // The next start finds the replacement at the published name. No
    // provisioning intended it, so it is refused again, and on every start after.
    for (let start = 0; start < 2; start += 1) {
      const again = open(file);
      const plain = counting(new FixtureFileKeyStore(dir));
      expect(() => hostDeviceSigner(again, plain)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNSAFE" }));
      expect(plain.created).toBe(0);
      expect(readHostDeviceKey(again)).toBeNull();
      expect(readHostDeviceKeyIntent(again)).toBe(intended);
      expect(fs.readFileSync(store.file, "utf8")).toBe(other);
      again.close();
    }
  });

  posixOnly("finishes or restarts a provisioning a crash interrupted, and records only a complete key", () => {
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
    expect(fs.statSync(store.file).nlink).toBe(1);
    // Only the unpublished temporary file of the first crash is left, never read or reused.
    expect(fs.readdirSync(dir).filter(name => name.startsWith("fixture-device-key.pem.partial-"))).toHaveLength(1);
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
    const file = path.join(tempDir(), "host.db");
    const db = open(file);
    const inner = memory();
    // The key is stored, then the host stops before recording it.
    const crashing: HostKeyStore = { kind: "fixture-file", load: () => inner.load(), create: key => { inner.create(key); throw new Error("power lost"); } };
    expect(() => hostDeviceSigner(db, crashing)).toThrow(/power lost/);
    expect(readHostDeviceKey(db)).toBeNull();
    const stored = inner.load()!;
    expect(readHostDeviceKeyIntent(db)).toBe(deviceSigner(stored).publicKey);
    db.close();
    const store = counting(inner);
    const restarted = open(file);
    expect(hostDeviceSigner(restarted, store).publicKey).toBe(deviceSigner(stored).publicKey);
    expect(store.created).toBe(0);
    expect(readHostDeviceKey(restarted)).toBe(deviceSigner(stored).publicKey);
  });

  it("never adopts a stored key that no provisioning of this host intended", () => {
    const db = open(path.join(tempDir(), "host.db"));
    const stray = generateDeviceKey().privateKey;
    const store = counting(memory(stray));
    expect(() => hostDeviceSigner(db, store)).toThrow(expect.objectContaining({ code: "HOST_DEVICE_KEY_UNSAFE" }));
    expect(store.created).toBe(0);
    expect(readHostDeviceKey(db)).toBeNull();
    expect(readHostDeviceKeyIntent(db)).toBeNull();
    // Nor can host.db record a key other than the intended one, or move the intent once a key is recorded.
    expect(() => db.prepare("INSERT INTO host_device_key (singleton, host_key, created_at) VALUES (1, ?, 1)").run(deviceSigner(stray).publicKey))
      .toThrow(/intended host device key/);
    const signer = hostDeviceSigner(db, memory());
    expect(() => db.prepare("UPDATE host_device_key_intent SET host_key = ?").run(deviceSigner(stray).publicKey)).toThrow(/already recorded/);
    expect(() => db.prepare("DELETE FROM host_device_key_intent").run()).toThrow(/already recorded/);
    expect(readHostDeviceKeyIntent(db)).toBe(signer.publicKey);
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
    expect(latestHostSchemaVersion()).toBe(40);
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
    expect((again.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number }).v).toBe(latestHostSchemaVersion());
    const reopened = new HostControllers(again, { hostId: HOST, profileId: PROFILE });
    expect(reopened.authenticate(kept.controllerId, kept.secret)).toMatchObject({ controllerId: kept.controllerId, epoch: 1 });
    expect(reopened.record(revoked.controllerId)).toMatchObject({ epoch: 2, revokedAt: expect.any(Number) });
    expect(reopened.authenticate(revoked.controllerId, revoked.secret)).toBeUndefined();
    expect(() => again.prepare("UPDATE host_controllers SET secret_hash = ?, grant_epoch = 2 WHERE controller_id = ?").run("b".repeat(64), kept.controllerId))
      .toThrow(/cannot change/);
  });
});

describe("host.db schema 6", () => {
  it("keeps the transcript append-only and each fixture edit on a receipt, settled once, even on a plain connection", () => {
    const file = path.join(tempDir(), "host.db");
    const db = open(file);
    const transcript = new HostTranscript(db, () => 7);
    const entry = { workspaceId: "w", bindingGeneration: 1, chatId: "c", turnId: "t" };
    expect(transcript.append({ ...entry, kind: "text", text: "one" })).toBe(1);
    expect(transcript.append({ ...entry, kind: "done", stopReason: "end_turn" })).toBe(2);
    // A remapped workspace never shows an older mapping's entries.
    expect(transcript.window({ workspaceId: "w", bindingGeneration: 2, chatId: "c" })).toEqual({ entries: [], hasOlder: false });
    const edits = new HostFixtureEdits(db, () => 7);
    // Only an operation the host accepted can carry an edit.
    expect(() => edits.claim({ operationId: "00000000-0000-4000-8000-000000000077", turnId: "t", workspaceId: "w", path: "README.md" }))
      .toThrow(/FOREIGN KEY/);
    db.close();
    handles.splice(handles.indexOf(db), 1);

    const plain = openSqlite(file);
    try {
      expect(plain.pragma("recursive_triggers", { simple: true })).toBe(0);
      const before = plain.prepare("SELECT * FROM host_transcript ORDER BY seq").all();
      for (const sql of [
        "INSERT OR REPLACE INTO host_transcript VALUES ('w', 1, 'c', 1, 't', 'text', 'forged', 9)",
        "INSERT INTO host_transcript VALUES ('w', 1, 'c', 1, 't', 'text', 'forged', 9)",
        "UPDATE host_transcript SET body = 'forged' WHERE seq = 1",
        "DELETE FROM host_transcript",
      ]) expect(() => plain.exec(sql), sql).toThrow();
      expect(plain.prepare("SELECT * FROM host_transcript ORDER BY seq").all()).toEqual(before);

      plain.pragma("foreign_keys = OFF");
      plain.exec("INSERT INTO host_fixture_edits VALUES ('op', 't', 'w', 'README.md', 'claimed', 1, NULL)");
      for (const sql of [
        "INSERT OR REPLACE INTO host_fixture_edits VALUES ('op', 't2', 'w', 'other.md', 'claimed', 2, NULL)",
        "UPDATE host_fixture_edits SET path = 'other.md', state = 'written', settled_at = 2",
        "UPDATE host_fixture_edits SET state = 'written'",
        "DELETE FROM host_fixture_edits",
      ]) expect(() => plain.exec(sql), sql).toThrow();
      plain.exec("UPDATE host_fixture_edits SET state = 'written', settled_at = 2");
      expect(() => plain.exec("UPDATE host_fixture_edits SET state = 'refused', settled_at = 3")).toThrow(/settles once/);
      expect(plain.prepare("SELECT path, state, settled_at FROM host_fixture_edits").all()).toEqual([{ path: "README.md", state: "written", settled_at: 2 }]);
    } finally {
      plain.close();
    }
  });
});

describe("host.db schema 15", () => {
  it("records provider session updates in full, keeps them append-only, and reads an unreadable one as a lost entry", () => {
    const file = path.join(tempDir(), "host.db");
    const db = open(file);
    const transcript = new HostTranscript(db, () => 7);
    const entry = { workspaceId: "w", bindingGeneration: 1, chatId: "c", turnId: "t" };
    const update: RemoteAgentUpdate = { sessionUpdate: "tool_call", toolCallId: "plan", title: "Plan", todos: [{ content: "Fix", status: "in_progress" }] };
    transcript.append({ ...entry, kind: "update", update });
    transcript.append({ ...entry, kind: "done", stopReason: "failed" });
    expect(transcript.window({ workspaceId: "w", bindingGeneration: 1, chatId: "c" }).entries).toEqual([
      { seq: 1, turnId: "t", kind: "update", update, recordedAt: 7 },
      { seq: 2, turnId: "t", kind: "done", stopReason: "failed", recordedAt: 7 },
    ]);
    expect(() => db.prepare("INSERT INTO host_transcript VALUES ('w', 1, 'c', 3, 't', 'update', 'not json', 9)").run()).toThrow(/CHECK/);
    db.prepare("INSERT INTO host_transcript VALUES ('w', 1, 'c', 3, 't', 'update', '{\"sessionUpdate\":\"provider_binding_update\"}', 9)").run();
    expect(transcript.window({ workspaceId: "w", bindingGeneration: 1, chatId: "c" }).entries.at(-1)).toEqual({ seq: 3, turnId: "t", kind: "gap", missing: 1, recordedAt: 9 });
    expect(() => db.exec("UPDATE host_transcript SET body = '{}' WHERE seq = 1")).toThrow(/cannot change/);
  });
});
