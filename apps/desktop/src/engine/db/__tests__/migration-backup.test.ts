import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openSqlite } from "../sqlite";
import { backupBeforeMigrations, migrationBackups } from "../migration-backup";
import { MIGRATIONS } from "../migrations";
import { openZerosDb, setZerosDbPathForTesting } from "../database";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function database(applied: number | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-migration-backup-"));
  dirs.push(dir);
  const file = path.join(dir, "zeros.db");
  const db = openSqlite(file);
  db.pragma("journal_mode = WAL");
  if (applied !== null) {
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    db.exec("CREATE TABLE chats (id TEXT PRIMARY KEY)");
    db.prepare("INSERT INTO chats (id) VALUES (?)").run("chat-1");
    for (let v = 1; v <= applied; v++) db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(v, `m${v}`);
  }
  return { dir, file, db };
}

describe("local database copy before migrations", () => {
  it("copies an existing database, including WAL contents, before it is migrated", () => {
    const { dir, file, db } = database(3);
    const copy = backupBeforeMigrations(db, file, 5, () => new Date("2026-11-16T09:00:00.000Z"));
    db.close();
    expect(copy).toBe(path.join(dir, "zeros.db.pre-migration-v3-20261116T090000000Z.bak"));
    expect(fs.statSync(copy!).mode & 0o777).toBe(0o600);
    const restored = openSqlite(copy!, { readonly: true });
    expect(restored.prepare("SELECT id FROM chats").all()).toEqual([{ id: "chat-1" }]);
    expect(restored.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 3 });
    restored.close();
  });

  it("does nothing for a new or already current database", () => {
    const fresh = database(null), current = database(5);
    expect(backupBeforeMigrations(fresh.db, fresh.file, 5)).toBeNull();
    expect(backupBeforeMigrations(current.db, current.file, 5)).toBeNull();
    expect(migrationBackups(fresh.file)).toEqual([]);
    expect(migrationBackups(current.file)).toEqual([]);
    fresh.db.close(); current.db.close();
  });

  it("keeps only the two newest copies", () => {
    const { file, db } = database(1);
    const stamps = ["2026-11-14", "2026-11-15", "2026-11-16"].map(day => new Date(`${day}T00:00:00.000Z`));
    for (const stamp of stamps) backupBeforeMigrations(db, file, 5, () => stamp);
    db.close();
    expect(migrationBackups(file).map(p => path.basename(p))).toEqual([
      "zeros.db.pre-migration-v1-20261115T000000000Z.bak",
      "zeros.db.pre-migration-v1-20261116T000000000Z.bak",
    ]);
  });

  it("never blocks migration when the copy cannot be written", () => {
    const { file, db } = database(1);
    const now = () => new Date("2026-11-16T09:00:00.000Z");
    // VACUUM INTO refuses a non-empty target, standing in for a full or read-only disk.
    fs.writeFileSync(`${file}.pre-migration-v1-20261116T090000000Z.bak`, "occupied");
    expect(backupBeforeMigrations(db, file, 5, now)).toBeNull();
    db.close();
  });

  it("leaves nothing behind of a copy that stopped part way", () => {
    const { dir, file, db } = database(1);
    const unfinished = () => fs.readdirSync(dir).filter(name => name.includes(".partial"));
    const journal = `${file}.pre-migration.partial-journal`;
    // SQLite leaves the journal of a copy it ran out of space for.
    const prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => sql.startsWith("VACUUM")
      ? { run: () => { fs.writeFileSync(journal, ""); throw new Error("database or disk is full"); } }
      : prepare(sql)) as typeof db.prepare;
    expect(backupBeforeMigrations(db, file, 5)).toBeNull();
    expect(unfinished()).toEqual([]);
    // A kill skips that cleanup, so the next copy starts with it.
    db.prepare = prepare;
    fs.writeFileSync(journal, "");
    expect(backupBeforeMigrations(db, file, 5)).not.toBeNull();
    db.close();
    expect(unfinished()).toEqual([]);
  });

  it("copies with macOS' own SQLite too, which takes no target that is there, not even an empty one", () => {
    const { dir, file, db } = database(3), prepare = db.prepare.bind(db);
    db.prepare = ((sql: string) => sql !== "VACUUM INTO ?" ? prepare(sql) : { run: (target: string) => {
      if (fs.existsSync(target)) throw new Error("output file already exists");
      // Nobody else may read it while it is written.
      if (process.platform !== "win32") expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
      return prepare(sql).run(target);
    } }) as typeof db.prepare;
    // What a version before this one left when it was killed.
    fs.writeFileSync(`${file}.pre-migration.partial`, "half");
    const copy = backupBeforeMigrations(db, file, 5, () => new Date("2026-12-25T17:00:00.000Z"));
    db.close();
    expect(copy).toBe(path.join(dir, "zeros.db.pre-migration-v3-20261225T170000000Z.bak"));
    if (process.platform !== "win32") expect(fs.statSync(copy!).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).filter(name => name.includes(".partial"))).toEqual([]);
  });

  it("copies a v49 database before v50 extends its settings table", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-migration-backup-"));
    dirs.push(dir);
    const file = path.join(dir, "zeros.db");
    const old = openSqlite(file);
    old.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
    for (const m of MIGRATIONS.filter((m) => m.version <= 49)) {
      if (m.version !== 22) old.exec(m.up);
      old.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(m.version, m.name);
    }
    old.prepare("INSERT INTO settings (key, value, scope) VALUES ('state-db-migrated', '1', 'local')").run();
    old.close();
    try {
      setZerosDbPathForTesting(file);
      expect(openZerosDb().prepare("SELECT key, scope, version FROM settings").all()).toEqual([
        { key: "state-db-migrated", scope: "local", version: 0 },
      ]);
    } finally {
      setZerosDbPathForTesting(null);
    }
    const [copy] = migrationBackups(file);
    expect(path.basename(copy!)).toMatch(/^zeros\.db\.pre-migration-v49-.*\.bak$/);
    const restored = openSqlite(copy!, { readonly: true });
    expect(restored.prepare("SELECT key, value, scope FROM settings").all()).toEqual([
      { key: "state-db-migrated", value: "1", scope: "local" },
    ]);
    expect(restored.prepare("SELECT name FROM sqlite_master WHERE name = 'repo_settings'").all()).toEqual([]);
    restored.close();
  });
});
