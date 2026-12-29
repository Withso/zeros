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
import { HostDirectoryStore } from "../directory-store";
import { HostReceiptLedger } from "../receipt-ledger";
import { RelayRoutes } from "../relay-routes";
import { generateDeviceKey } from "../device-keys";
import { hostMigrations, latestHostSchemaVersion, openHostStateDb, reserveRelayGeneration } from "../host-db";
import { HOST_RELAY_ENVIRONMENTS } from "@zeros/protocol/relay/environments";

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

  // A host runs only what is above its newest version: with 28 on it before 27 came, 27 would never run there, and nothing says so.
  it("numbers its versions one after another, so whichever merges first has the lower one", () => {
    expect(hostMigrations().map(m => m.version)).toEqual(hostMigrations().map((_, i) => i + 1));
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

  it("keeps every waiting message, and lets one with a file have no words", () => {
    const target = file(), files = hostMigrations().find(migration => migration.name === "files that came with a message")!;
    hostDbAt(target, files.version - 1);
    const before = openSqlite(target);
    // As SQLite keeps it, without comments and spaces.
    const plain = (sql: string | null) => (sql ?? "").replace(/--.*$/gm, "").replaceAll('"', "").replace(/\s+/g, " ").replace(/ ?([(),]) ?/g, "$1").trim();
    const whole = (db: Database.Database) => new Map(schema(db).map(row => [`${row.type} ${row.name}`, plain(row.sql)]));
    const rows = (db: Database.Database) => db.prepare("SELECT * FROM host_prompt_queue ORDER BY chat_id, position").all();
    const received = whole(before).get("trigger host_prompt_states_received")!;
    before.exec("PRAGMA foreign_keys = OFF; DROP TRIGGER host_prompt_states_received");
    const columns = before.prepare("PRAGMA table_xinfo(host_prompt_queue)").all() as { name: string; type: string }[];
    const workspace = randomUUID(), chat = randomUUID();
    const insert = (position: number, more: Record<string, unknown> = {}) => {
      const id = randomUUID(), turn = (more.turn_id as string | undefined) ?? null;
      before.prepare("INSERT INTO host_prompt_states (operation_id, sender_controller, state, turn_id) VALUES (?, ?, ?, ?)").run(id, randomUUID(), turn ? "running" : "queued", turn);
      // Whatever an earlier version gave the table, each column has a value of its own here.
      const row = { ...Object.fromEntries(columns.map(({ name, type }) => [name, type === "INTEGER" ? 1 : `its ${name} ${position}`])),
        workspace_id: workspace, chat_id: chat, grant_epoch: 3, speed: position % 2 ? "fast" : null, operation_id: id, position, turn_id: null, ...more };
      before.prepare(`INSERT INTO host_prompt_queue (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(name => `@${name}`).join()})`).run(row);
      return id;
    };
    insert(5); insert(-4); insert(2, { turn_id: randomUUID() }); insert(1, { chat_id: randomUUID() });
    const waits = insert(3), was = { rows: rows(before), whole: whole(before) };
    before.exec(received);
    before.close();

    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    expect(rows(db)).toEqual(was.rows);
    expect(was.rows).toHaveLength(5);
    // In the whole file only the shortest length is another, beside what came with the files.
    const now = whole(db), queue = "table host_prompt_queue", rule = "CHECK(length(CAST(prompt AS BLOB))";
    expect(was.whole.get(queue)).toContain(`${rule}BETWEEN 1 AND 100000)`);
    was.whole.set(queue, was.whole.get(queue)!.replace(`${rule}BETWEEN 1 AND 100000)`, `${rule}<= 100000)`)).set("trigger host_prompt_states_received", received);
    const states = "table host_prompt_states", took = ",joined_turn TEXT CHECK(joined_turn IS NULL OR state = 'dropped')";
    now.set(states, now.get(states)!.replace(took, ""));
    for (const name of [...now.keys()].filter(name => / host_(?:prompt_)?attachments/.test(name))) now.delete(name);
    // A later step widens this list.
    was.whole.set("table host_relay_generations", now.get("table host_relay_generations")!);
    was.whole.set("table host_turn_interruptions", "CREATE TABLE host_turn_interruptions(turn_id TEXT PRIMARY KEY,reason TEXT NOT NULL)");
    expect(Object.fromEntries(now)).toEqual(Object.fromEntries(was.whole));
    const say = (prompt: string) => () => {
      db.prepare("DELETE FROM host_prompt_queue WHERE operation_id = ?").run(waits);
      db.prepare(`INSERT INTO host_prompt_queue (operation_id, workspace_id, binding_generation, repository_id, native_workspace_id, chat_id, position, grant_epoch, prompt)
        VALUES (?, ?, 1, 'web', 'native', ?, 9, 1, ?)`).run(waits, workspace, chat, prompt);
    };
    expect(say("")).not.toThrow();
    expect(say("x".repeat(100_001))).toThrow("CHECK");
  });

  it("is refused, unchanged, by a host whose newest schema is older", () => {
    const target = file();
    openHostStateDb(target, { bootId: randomUUID() }).close();
    const db = openSqlite(target, { readonly: true });
    handles.push(db);
    expect(latestHostSchemaVersion()).toBe(41);
    expect(classifyDatabaseSchema(db, 41)).toEqual({ kind: "versioned", version: 41 });
    for (const older of [18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40]) expect(classifyDatabaseSchema(db, older)).toMatchObject({ kind: "unrecognized", reason: "newer", version: 41 });
  });

  it("keeps an enrolled schema 23 host as it was, with connections not paused", () => {
    const target = file(), enrolled = { machineId: randomUUID(), origin: "https://zeros.example", trust: { sequence: 1, key: generateDeviceKey().signer.publicKey } };
    hostDbAt(target, 23);
    const before = openSqlite(target);
    new HostDirectoryStore(before).enroll({ ...enrolled, personalOwner: null }, 1);
    before.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    expect(new HostDirectoryStore(db).read()).toEqual({ ...enrolled, directory: null, age: { ageMs: null, at: null }, paused: false });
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

  /** A schema 20 host with a paired device, its workspace and one accepted operation, upgraded. */
  function peopled() {
    const target = file();
    hostDbAt(target, 20);
    const before = openSqlite(target);
    const { identity, controllerId } = legacyDevice(before);
    before.prepare("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES ('web', '/r', '/r/.git', '1', '1', 1)").run();
    before.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    const receipt = () => {
      const id = randomUUID();
      db.prepare(`INSERT INTO remote_receipts (operation_id, controller_id, host_id, profile_id, payload_digest, target_kind, repository_id,
        native_workspace_id, binding_generation, state, boot_id, accepted_at, recorded_at)
        VALUES (?, ?, ?, ?, ?, 'workspace', 'web', 'ws_abcdef-one', 1, 'accepted', ?, 1, 1)`)
        .run(id, controllerId, identity.hostId, identity.profileId, "0".repeat(64), randomUUID());
      return id;
    };
    return { db, controllerId, receipt };
  }

  it("gives a schema 20 host no people, no wider access and nothing waiting", () => {
    const { db, controllerId } = peopled();
    for (const table of ["host_directory", "remote_workspace_access", "remote_workspace_shares", "host_repository_projects", "host_workspace_refs",
      "host_device_consents", "host_prompt_states", "host_prompt_queue", "host_prompt_pauses", "host_transcript_senders", "host_people", "host_turn_payers", "host_running", "host_clone_key",
      "host_directory_devices", "host_repository_github"])
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT repositories, grant_epoch, revoked_at FROM host_controllers WHERE controller_id = ?").get(controllerId))
      .toEqual({ repositories: '{"web":["read"]}', grant_epoch: 1, revoked_at: null });
  });

  it("keeps a prompt's state after its text, its sender for good, and runs one at a time in a chat", () => {
    const { db, controllerId, receipt } = peopled();
    const [workspace, chat] = [randomUUID(), randomUUID()];
    const record = (id = receipt(), state = "queued") => {
      db.prepare("INSERT INTO host_prompt_states (operation_id, sender_controller, state) VALUES (?, ?, ?)").run(id, controllerId, state);
      return id;
    };
    const save = (position: number, id = record()) => {
      db.prepare(`INSERT INTO host_prompt_queue (operation_id, workspace_id, binding_generation, repository_id, native_workspace_id, chat_id, position,
        grant_epoch, prompt) VALUES (?, ?, 1, 'web', 'ws_abcdef-one', ?, ?, 1, 'text')`).run(id, workspace, chat, position);
      return id;
    };
    const change = (table: string) => (id: string, set: string, ...values: unknown[]) =>
      db.prepare(`UPDATE ${table} SET ${set} WHERE operation_id = ?`).run(...values, id);
    const state = change("host_prompt_states"), queue = change("host_prompt_queue");
    const start = (id: string, turn = randomUUID()) => { queue(id, "turn_id = ?", turn); state(id, "state = 'running', turn_id = ?", turn); return turn; };
    const end = (id: string) => db.prepare("DELETE FROM host_prompt_queue WHERE operation_id = ?").run(id);

    const first = save(1), second = save(2);
    expect(() => save(2, record())).toThrow(/UNIQUE/);
    expect(() => save(3, receipt())).toThrow(/FOREIGN KEY/);
    expect(() => record(randomUUID())).toThrow("under its receipt");
    expect(() => record(first)).toThrow("under its receipt");
    const turn = start(first);
    expect(() => queue(second, "turn_id = ?", randomUUID())).toThrow(/UNIQUE/);
    queue(second, "position = 0");
    for (const set of ["prompt = 'other'", "mode_id = 'plan'", "chat_id = 'x'", "grant_epoch = 2"]) expect(() => queue(second, set)).toThrow("keeps what was sent");
    expect(() => state(first, "state = 'queued', turn_id = NULL")).toThrow("moves forward");
    expect(() => state(first, "turn_id = ?", randomUUID())).toThrow("moves forward");
    expect(() => state(second, "sender_controller = 'x'")).toThrow("moves forward");
    expect(() => state(second, "state = 'running'")).toThrow(/CHECK/);
    end(first);
    start(second);
    state(second, "state = 'dropped', turn_id = NULL");
    end(second);
    expect(() => state(second, "state = 'running', turn_id = ?", randomUUID())).toThrow("moves forward");
    expect(() => db.prepare("DELETE FROM host_prompt_states").run()).toThrow("as long as its receipt");
    expect(db.prepare("SELECT operation_id, state, turn_id FROM host_prompt_states ORDER BY state DESC").all().filter(row => (row as { state: string }).state !== "queued"))
      .toEqual([{ operation_id: first, state: "running", turn_id: turn }, { operation_id: second, state: "dropped", turn_id: null }]);
  });

  it("pauses a chat for a person or for the host itself, and keeps who paid for a turn", () => {
    const { db, controllerId, receipt } = peopled();
    const pause = (reason: string, controller: string | null, operation: string | null) => db.prepare(`INSERT INTO host_prompt_pauses
      (workspace_id, binding_generation, chat_id, reason, paused_controller, operation_id) VALUES (?, 1, ?, ?, ?, ?)`).run(randomUUID(), randomUUID(), reason, controller, operation);
    pause("stopped", controllerId, receipt());
    pause("away", null, null);
    expect(() => pause("stopped", null, null)).toThrow(/CHECK/);
    expect(() => pause("stopped", controllerId, null)).toThrow(/CHECK/);
    expect(() => pause("away", controllerId, null)).toThrow(/CHECK/);

    const pay = (source: string, id: string | null) => db.prepare("INSERT INTO host_turn_payers (turn_id, source, payer_id, provider) VALUES (?, ?, ?, 'claude')").run(randomUUID(), source, id);
    pay("machine", null);
    pay("personal", randomUUID());
    expect(() => pay("machine", randomUUID())).toThrow(/CHECK/);
    expect(() => pay("organization", null)).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE host_turn_payers SET source = 'machine', payer_id = NULL").run()).toThrow("keeps who paid");
    expect(() => db.prepare("DELETE FROM host_turn_payers").run()).toThrow("keeps who paid");
  });

  it("keeps one sender for each message of a turn", () => {
    const { db, controllerId, receipt } = peopled();
    const turn = randomUUID();
    const sent = (seq: number) => db.prepare("INSERT INTO host_transcript_senders (turn_id, seq, operation_id, sender_controller) VALUES (?, ?, ?, ?)").run(turn, seq, receipt(), controllerId);
    sent(1);
    sent(4);
    expect(() => sent(4)).toThrow(/UNIQUE/);
    expect(() => db.prepare("UPDATE host_transcript_senders SET sender_account = 'x'").run()).toThrow("keeps its sender");
    expect(() => db.prepare("DELETE FROM host_transcript_senders").run()).toThrow("keeps its sender");
  });

  it("never takes a directory, its key or a workspace's access back, and releases a host only without devices", () => {
    const { db, controllerId } = peopled();
    const key = "A".repeat(43), other = "B".repeat(43);
    db.prepare("INSERT INTO host_directory (singleton, machine_id, origin, key_sequence, key, enrolled_at) VALUES (1, ?, 'https://api.example.test', 2, ?, 1)").run(randomUUID(), key);
    const set = (change: string, ...values: unknown[]) => db.prepare(`UPDATE host_directory SET ${change}`).run(...values);
    set("revision = 5, document = '{}', age_ms = 0, age_at = 1");
    expect(() => set("revision = 4")).toThrow("never go back");
    expect(() => set("revision = NULL, document = NULL")).toThrow("never go back");
    expect(() => set("key_sequence = 1")).toThrow("never go back");
    expect(() => set("key = ?", other)).toThrow("never go back");
    expect(() => set("origin = 'https://other.example.test'")).toThrow("never go back");
    set("key_sequence = 3, key = ?", other);
    set("revision = 6, age_ms = NULL, age_at = NULL");
    expect(() => db.prepare("INSERT OR REPLACE INTO host_directory (singleton, machine_id, origin, key_sequence, key, enrolled_at) VALUES (1, ?, 'https://api.example.test', 1, ?, 1)").run(randomUUID(), key))
      .toThrow("already enrolled");
    expect(() => db.prepare("DELETE FROM host_directory").run()).toThrow("End every device");

    const workspace = randomUUID(), [arun, priya] = [randomUUID(), randomUUID()];
    db.prepare("INSERT INTO remote_workspace_access (workspace_id, creator_account, creator_controller, owner_account) VALUES (?, ?, ?, ?)").run(workspace, arun, controllerId, arun);
    const move = (change: string, ...values: unknown[]) => db.prepare(`UPDATE remote_workspace_access SET ${change}`).run(...values);
    expect(db.prepare("SELECT visibility, revision, owner_revision FROM remote_workspace_access").get()).toEqual({ visibility: "private", revision: 1, owner_revision: 1 });
    expect(() => move("visibility = 'project'")).toThrow("one revision at a time");
    expect(() => move("owner_account = ?, revision = 2", priya)).toThrow("one revision at a time");
    expect(() => move("creator_account = ?, revision = 2", priya)).toThrow("one revision at a time");
    move("owner_account = ?, owner_revision = 2, revision = 2", priya);
    move("visibility = 'project', revision = 3");
    expect(() => db.prepare("DELETE FROM remote_workspace_access").run()).toThrow("keeps its owner");

    db.prepare("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = 2 WHERE controller_id = ?").run(controllerId);
    db.prepare("DELETE FROM host_directory").run();
    db.prepare("DELETE FROM remote_workspace_access").run();
  });

  it("keeps the GitHub repository its owner named, as one owner and one name", () => {
    const { db } = peopled();
    const set = (project: string) => db.prepare("INSERT OR REPLACE INTO host_repository_github VALUES ('web', ?, 1)").run(project);
    for (const project of ["withso/zeros", "withso/.github", "a/b"]) set(project);
    for (const project of ["zeros", "/zeros", "withso/", "withso/a/b", "withso/ze ros", "-withso/zeros", "https://github.com/a/b", "withso/zeros?x"])
      expect(() => set(project), project).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO host_repository_github VALUES ('unknown', 'withso/zeros', 1)").run()).toThrow(/FOREIGN KEY/);
  });

  it("asks only a control plane named by its origin alone, over HTTPS or on this computer", () => {
    const { db } = peopled();
    const enroll = (origin: string) => db.transaction(() => {
      db.prepare("INSERT INTO host_directory (singleton, machine_id, origin, key_sequence, key, enrolled_at) VALUES (1, ?, ?, 1, ?, 1)").run(randomUUID(), origin, "A".repeat(43));
      throw new Error("kept nothing");
    })();
    for (const origin of ["https://api.example.test", "https://api.example.test:8443", "http://127.0.0.1:4000", "http://localhost:4000", "http://[::1]:4000",
      "https://dev-api.zeros.build/p/zd-3/0123456789ab", "https://dev-api.zeros.build/p/zd-a1b2c3d4/0123456789ab"])
      expect(() => enroll(origin), origin).toThrow("kept nothing");
    for (const origin of ["https://dev-api.zeros.build/p/zd-3", "https://dev-api.zeros.build/p/zd-3/0123456789ab/v1", "https://dev-api.zeros.build/p/zd-3/x/0123456789ab",
      "https://dev-api.zeros.build/p/zd-?/0123456789ab", "https://dev-api.zeros.build/p/zd-3/0123456789a", "https://other.example.test/p/zd-3/0123456789ab",
      "http://api.example.test", "https://", "https://api.example.test/", "https://api.example.test/v1", "https://api.example.test?x", "https://api.example.test#x",
      "https://me@api.example.test", "https://API.example.test", "http://127.0.0.1.example.test:80", "http://localhost.example.test:80", "http://127.0.0.1:4000/x"])
      expect(() => enroll(origin), origin).toThrow(/CHECK/);
  });

  it("ends what the owner allowed a device with that device's access, and allows an unpaired one nothing", () => {
    const { db, controllerId } = peopled();
    const allow = (id: string, consent: string) => db.prepare("INSERT INTO host_device_consents (controller_id, consent, wording, accepted_at) VALUES (?, ?, 1, 1)").run(id, consent);
    allow(controllerId, "untracked-files");
    allow(controllerId, "full-terminal");
    expect(() => allow(controllerId, "everything")).toThrow(/CHECK/);
    expect(() => allow(randomUUID(), "full-terminal")).toThrow("Only a paired device");
    db.prepare("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = 2 WHERE controller_id = ?").run(controllerId);
    expect(db.prepare("SELECT COUNT(*) AS n FROM host_device_consents").get()).toEqual({ n: 0 });
    expect(() => allow(controllerId, "full-terminal")).toThrow("Only a paired device");
  });

  it("names a stash by its commit, and each branch, tag or stash once", () => {
    const { db } = peopled();
    const made = (kind: string, name: string) => db.prepare("INSERT INTO host_workspace_refs (repository_id, kind, name, workspace_id, recorded_at) VALUES ('web', ?, ?, ?, 1)").run(kind, name, randomUUID());
    made("branch", "zeros/w-1");
    made("tag", "zeros/w-1");
    made("stash", "a".repeat(40));
    expect(() => made("branch", "zeros/w-1")).toThrow(/UNIQUE/);
    expect(() => made("stash", "stash@{0}")).toThrow(/CHECK/);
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
    // The table has its own copy of the list.
    for (const environment of HOST_RELAY_ENVIRONMENTS) if (environment !== room.environment) expect(reserveRelayGeneration(next, { ...room, environment }, 101)).toBe(1);
    expect(reserveRelayGeneration(next, { ...room, roomId: randomToken(16) }, 101)).toBe(1);
  });

  it("goes on counting where it was, for each environment, after the list of them grew", () => {
    const target = file(), before = hostMigrations().find(migration => migration.name === "relay certificate generations in Production")!.version - 1;
    hostDbAt(target, before);
    const old = openSqlite(target);
    for (const [environment, generation] of [["dev", 1], ["staging", 5], ["alpha", 9]] as const)
      old.prepare("INSERT INTO host_relay_generations VALUES (?, ?, ?, 100)").run(environment, room.roomId, generation);
    expect(() => old.prepare("INSERT INTO host_relay_generations VALUES ('production', ?, 1, 100)").run(room.roomId)).toThrow("CHECK");
    old.close();
    const db = openHostStateDb(target, { bootId: randomUUID() });
    handles.push(db);
    expect(HOST_RELAY_ENVIRONMENTS.map(environment => reserveRelayGeneration(db, { ...room, environment }, 101))).toEqual([2, 6, 10, 1]);
    expect(() => db.prepare("INSERT INTO host_relay_generations VALUES ('elsewhere', ?, 1, 100)").run(room.roomId)).toThrow("CHECK");
  });

  it("never wraps or publishes from a transaction that could still roll back", () => {
    const db = openHostStateDb(file(), { bootId: randomUUID() });
    handles.push(db);
    expect(() => db.transaction(() => reserveRelayGeneration(db, room, 10))()).toThrow();
    db.prepare("INSERT INTO host_relay_generations VALUES (?, ?, 4294967295, 1)").run(room.environment, room.roomId);
    expect(() => reserveRelayGeneration(db, room, 10)).toThrow();
  });
});
