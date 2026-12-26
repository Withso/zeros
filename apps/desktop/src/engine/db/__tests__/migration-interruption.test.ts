import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openZerosDb, setZerosDbPathForTesting } from "../database";
import { classifyDatabaseSchema, migrationBackups, prepareMigrationBackup } from "../migration-backup";
import { latestSchemaVersion, MIGRATIONS, runMigrations } from "../migrations";
import { openSqlite } from "../sqlite";

function profileAt(version: number) {
  const dir = mkdtempSync(join(tmpdir(), "zeros-interrupted-"));
  onTestFinished(() => {
    setZerosDbPathForTesting(null);
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, "zeros.db");
  const db = openSqlite(file);
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  for (const migration of MIGRATIONS.filter(m => m.version <= version)) {
    if (migration.version !== 22) db.exec(migration.up);
    db.prepare("INSERT INTO schema_migrations (version, name) VALUES (?, ?)").run(migration.version, migration.name);
  }
  db.prepare("INSERT INTO chats (id, title) VALUES ('chat', 'saved')").run();
  setZerosDbPathForTesting(file);
  return { dir, file, db };
}

const versionOf = (file: string) => {
  const db = openSqlite(file, { readonly: true });
  try { return classifyDatabaseSchema(db, latestSchemaVersion()); } finally { db.close(); }
};

it("never lists an unfinished copy as a recovery copy, and replaces one a killed start left", () => {
  const { dir, file, db } = profileAt(55);
  const good = prepareMigrationBackup(db, file, 56, () => new Date("2026-12-20T00:00:00Z"));
  // The process dies inside VACUUM INTO: whatever it named so far stays on disk.
  let named = "";
  const interrupted = new Proxy(db, { get(target, key) {
    if (key !== "prepare") return Reflect.get(target, key);
    return (sql: string) => sql !== "VACUUM INTO ?" ? target.prepare(sql) : { run(copy: string) {
      writeFileSync(named = copy, "SQLite format 3");
      throw new Error("killed");
    } };
  } });
  expect(prepareMigrationBackup(interrupted, file, 56, () => new Date("2026-12-21T00:00:00Z"))).toMatchObject({ outcome: "failed" });
  // Fails if anything of the unfinished copy is still there.
  mkdirSync(dirname(named));
  writeFileSync(named, "SQLite format 3", { flag: "wx" });
  expect(good).toMatchObject({ outcome: "created", file: migrationBackups(file)[0] });
  expect(migrationBackups(file)).toHaveLength(1);

  const next = prepareMigrationBackup(db, file, 56, () => new Date("2026-12-22T00:00:00Z"));
  db.close();
  expect(next.outcome).toBe("created");
  expect(migrationBackups(file)).toHaveLength(2);
  for (const copy of migrationBackups(file)) expect(versionOf(copy)).toEqual({ kind: "versioned", version: 55 });
  expect(readdirSync(dir).filter(name => name.includes("pre-migration"))).toHaveLength(2);
});

it("leaves the old schema whole when a later step of the same upgrade fails, however often it is retried", () => {
  const { file, db } = profileAt(53);
  db.exec(`CREATE TRIGGER reject_step BEFORE INSERT ON schema_migrations WHEN NEW.version = 56
    BEGIN SELECT RAISE(ABORT, 'broken step'); END;`);
  db.close();
  for (let attempt = 0; attempt < 4; attempt++) expect(() => openZerosDb({ requireMigrationBackup: true })).toThrow("broken step");
  expect(versionOf(file)).toEqual({ kind: "versioned", version: 53 });
  expect(migrationBackups(file).map(versionOf)).toEqual([53, 53].map(version => ({ kind: "versioned", version })));

  const repaired = openSqlite(file);
  repaired.exec("DROP TRIGGER reject_step");
  repaired.close();
  expect(openZerosDb({ requireMigrationBackup: true }).prepare("SELECT title FROM chats WHERE id = 'chat'").get()).toEqual({ title: "saved" });
});

// v0.1.0, the first release, shipped schema 23.
it("keeps a v0.1.0 database whole wherever the disk fills during its upgrade", () => {
  const { file, db } = profileAt(23);
  const contents = () => JSON.stringify([db.prepare("SELECT * FROM sqlite_master").all(), db.prepare("SELECT * FROM schema_migrations").all(), db.prepare("SELECT * FROM chats").all()]);
  const before = contents(), pages = db.pragma("page_count", { simple: true }) as number;
  let refused = 0;
  for (let free = 0; ; free += 8) {
    db.pragma(`max_page_count = ${pages + free}`);
    try { runMigrations(db); break; } catch (error) {
      expect(error).toMatchObject({ code: "SQLITE_FULL" });
      expect(contents()).toBe(before);
      refused++;
    }
  }
  db.close();
  expect(refused).toBeGreaterThan(3);
  expect(versionOf(file)).toEqual({ kind: "versioned", version: latestSchemaVersion() });
  expect(openZerosDb().prepare("SELECT title FROM chats WHERE id = 'chat'").get()).toEqual({ title: "saved" });
});

it("refuses to replace an existing copy of the same name", () => {
  const { file, db } = profileAt(55);
  const now = () => new Date("2026-12-20T00:00:00Z");
  const first = prepareMigrationBackup(db, file, 56, now);
  if (first.outcome !== "created") throw new Error("no copy");
  const bytes = readFileSync(first.file);
  expect(prepareMigrationBackup(db, file, 56, now)).toMatchObject({ outcome: "failed" });
  db.close();
  expect(readFileSync(first.file).equals(bytes)).toBe(true);
});
