import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeZerosDbStrict, openZerosDb, setZerosDbPathForTesting, UnsupportedDatabaseSchemaError } from "../database";
import { neededStep } from "../migration-backup";
import { MIGRATIONS, type Migration } from "../migrations";

// Somebody who goes back to an earlier version finds their data, or hears why not. Never an app that looks empty.

const dirs: string[] = [], released = MIGRATIONS.length, latest = MIGRATIONS.at(-1)!.version;
const required = MIGRATIONS.findLast(step => step.older !== "works")!.version;
afterEach(() => {
  setZerosDbPathForTesting(null);
  MIGRATIONS.length = released;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function database() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-older-")));
  dirs.push(dir);
  return join(dir, "zeros.db");
}
/** An app that also has these steps opens the database and does something there. */
function as<T>(later: Migration[], file: string, work: (db: ReturnType<typeof openZerosDb>) => T, options?: { requireMigrationBackup: true }): T {
  MIGRATIONS.length = released;
  MIGRATIONS.push(...later);
  setZerosDbPathForTesting(file);
  try { return work(openZerosDb(options)); } finally { closeZerosDbStrict(); }
}
const adds: Migration = { version: latest + 1, name: "made up", older: "works", up: "CREATE TABLE later (id TEXT PRIMARY KEY); ALTER TABLE chats ADD COLUMN later TEXT;" };
const changes: Migration = { version: latest + 1, name: "made up", older: "refuses", up: "ALTER TABLE chats RENAME COLUMN title TO words;" };
const chat = (db: ReturnType<typeof openZerosDb>, id: string) => db.prepare("INSERT INTO chats (id, folder, title, created_at, updated_at) VALUES (?, '/f', ?, 1, 1)").run(id, id);
const titles = (db: ReturnType<typeof openZerosDb>) => (db.prepare("SELECT title FROM chats ORDER BY id").all() as { title: string }[]).map(row => row.title);
/** The last step it has, and the last one that an app needs for it. */
const steps = (db: ReturnType<typeof openZerosDb>) => {
  const { v } = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
  return [v, neededStep.read(db, v)];
};

describe("branch ownership by repository folder", () => {
  type Db = ReturnType<typeof openZerosDb>;
  function openAt(file: string, version: number, work: (db: Db) => void) {
    const later = MIGRATIONS.splice(version);
    setZerosDbPathForTesting(file);
    try { work(openZerosDb({ requireMigrationBackup: true })); }
    finally { MIGRATIONS.push(...later); closeZerosDbStrict(); }
  }
  const add = (db: Db, id: string, root: string, slug: string, branch = "topic") =>
    db.prepare(`INSERT INTO workspaces (id, repo_root, repo_slug, branch, base_branch, path, status, created_at)
                VALUES (?, ?, ?, ?, 'main', ?, 'in-progress', 1)`).run(id, root, slug, branch, "/" + id);
  const ids = (db: Db) => db.prepare("SELECT id FROM workspaces ORDER BY id").pluck().all();

  it("keeps both clones when the previous app opens the database and writes again", () => {
    const file = database();
    openAt(file, 57, db => add(db, "a", "/work/api", "api"));
    openAt(file, 58, db => add(db, "b", "/private/api", "api"));
    openAt(file, 57, db => {
      expect(steps(db)).toEqual([58, 57]);
      expect(ids(db)).toEqual(["a", "b"]);
      add(db, "c", "/work/api", "api", "another");
    });
    openAt(file, 58, db => expect(ids(db)).toEqual(["a", "b", "c"]));
  });

  it("logs a conflict and keeps the old index and rows when one folder already has duplicates", () => {
    const file = database();
    openAt(file, 57, db => {
      add(db, "a", "/work/api", "api");
      add(db, "b", "/work/api", "renamed", "Topic");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      openAt(file, 58, db => {
        expect(ids(db)).toEqual(["a", "b"]);
        expect(() => add(db, "c", "/private/api", "api")).toThrow(/UNIQUE/);
        expect(steps(db)).toEqual([58, 57]);
      });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("idx_workspaces_branch_unique"));
    } finally { warn.mockRestore(); }
    openAt(file, 57, db => expect(ids(db)).toEqual(["a", "b"]));
  });
});

describe("an app that lacks a step", () => {
  it.each([undefined, { requireMigrationBackup: true } as const])("goes on with a database whose newer step only adds, and changes nothing about it (%j)", options => {
    const file = database();
    as([], file, db => chat(db, "a"));
    as([adds], file, db => { chat(db, "b"); db.prepare("UPDATE chats SET later = 'kept' WHERE id = 'b'").run(); });
    const files = readdirSync(join(file, ".."));
    as([], file, db => {
      expect(titles(db)).toEqual(["a", "b"]);
      expect(steps(db)).toEqual([latest + 1, required]);
      chat(db, "c");
      db.prepare("UPDATE chats SET title = 'b2' WHERE id = 'b'").run();
    }, options);
    // It made no copy either: it ran no step.
    expect(readdirSync(join(file, "..")).filter(name => name.endsWith(".bak"))).toEqual(files.filter(name => name.endsWith(".bak")));
    as([adds], file, db => {
      expect(titles(db)).toEqual(["a", "b2", "c"]);
      expect(steps(db)).toEqual([latest + 1, required]);
      expect(db.prepare("SELECT later FROM chats ORDER BY id").pluck().all()).toEqual([null, "kept", null]);
    });
  });

  it.each([undefined, { requireMigrationBackup: true } as const])("refuses one whose newer step changes what was there, and leaves it as it is (%j)", options => {
    const file = database();
    as([changes], file, db => db.prepare("INSERT INTO chats (id, folder, words, created_at, updated_at) VALUES ('a', '/f', 'a', 1, 1)").run());
    expect(() => as([], file, () => {}, options)).toThrow(UnsupportedDatabaseSchemaError);
    expect(() => as([], file, () => {}, options)).toThrow(`The database is at schema ${latest + 1}, newer than this engine supports (${latest}).`);
    as([changes], file, db => expect(db.prepare("SELECT words FROM chats").pluck().all()).toEqual(["a"]));
  });

  it("refuses one that says nothing about it, or something that can't be", () => {
    // Nothing, nonsense, a step this app lacks, and a word from before that step.
    for (const value of [0, -1, neededStep.write(latest + 1, latest + 1), neededStep.write(latest, latest)]) {
      const file = database();
      as([adds], file, db => db.pragma(`user_version = ${value}`));
      expect(() => as([], file, () => {})).toThrow(UnsupportedDatabaseSchemaError);
    }
  });

  it("goes by the last step that changes something, also when later ones only add", () => {
    const file = database(), more: Migration = { version: latest + 2, name: "made up too", older: "works", up: "CREATE TABLE even_later (id TEXT);" };
    as([changes, more], file, db => expect(steps(db)).toEqual([latest + 2, latest + 1]));
    expect(() => as([], file, () => {})).toThrow(UnsupportedDatabaseSchemaError);
    as([changes], file, db => expect(steps(db)).toEqual([latest + 2, latest + 1]));
  });

  it("finds the same word in the copy that is made before a step", () => {
    const file = database(), next: Migration = { version: latest + 2, name: "made up too", older: "refuses", up: "DROP TABLE later;" };
    as([adds], file, () => {});
    as([adds, next], file, db => expect(steps(db)).toEqual([latest + 2, latest + 2]));
    const copy = readdirSync(join(file, "..")).find(name => name.includes(`.pre-migration-v${latest + 1}-`))!, back = database();
    copyFileSync(join(file, "..", copy), back);
    as([], back, db => expect(steps(db)).toEqual([latest + 1, required]));
  });
});

/** Why the app before a step could trip over it. Nothing is left when it only adds a table, an index on that, or a column that is empty or has a default. */
function objections(up: string): string[] {
  if (up === "DROP INDEX idx_workspaces_branch_unique; CREATE UNIQUE INDEX idx_workspaces_branch_unique ON workspaces(repo_root, lower(branch));") return [];
  const text = up.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/'(?:[^']|'')*'/g, "''");
  const statements = text.split(";").map(part => part.trim().replace(/\s+/g, " ")).filter(Boolean), made = new Set<string>();
  const name = String.raw`["\[\x60]?(\w+)["\]\x60]?`;
  return statements.flatMap(statement => {
    const table = new RegExp(`^CREATE TABLE (?:IF NOT EXISTS )?${name} ?\\((.*)\\)(?: (?:STRICT|WITHOUT ROWID|, )+)?$`, "i").exec(statement);
    if (table) {
      made.add(table[1]!.toLowerCase());
      // Without it the older app couldn't delete the row that this one names.
      return (table[2]!.match(/\bREFERENCES\b[^,]*/gi) ?? []).filter(part => !/\bON DELETE (?:CASCADE|SET NULL)\b/i.test(part)).map(part => `keeps a row from being deleted: ${part}`);
    }
    const index = new RegExp(`^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?${name} ON ${name} ?\\(`, "i").exec(statement);
    if (index) return made.has(index[2]!.toLowerCase()) ? [] : [`an index on a table that was there: ${statement}`];
    const column = new RegExp(`^ALTER TABLE ${name} ADD (?:COLUMN )?(.*)$`, "i").exec(statement);
    if (column) return /\bREFERENCES\b|\bUNIQUE\b|\bGENERATED\b|\bAS \(/i.test(column[2]!) || (/\bNOT NULL\b/i.test(column[2]!) && !/\bDEFAULT\b/i.test(column[2]!)) ? [`more than a plain column: ${statement}`] : [];
    return [`not only added: ${statement}`];
  });
}

describe("the steps", () => {
  it("only add something where they say that an older app works with them", () => {
    for (const step of MIGRATIONS.filter(step => step.older === "works")) expect([step.version, objections(step.up)]).toEqual([step.version, []]);
    expect(objections(adds.up)).toEqual([]);
    // The last one from before the rule, which 0.1.32 lacks.
    expect(objections(MIGRATIONS.find(step => step.version === 57)!.up)).toEqual([]);
  });

  it.each([
    "UPDATE chats SET title = ''", "DELETE FROM chats", "INSERT INTO settings (key) VALUES ('x')", "DROP TABLE chats", "DROP INDEX i",
    "ALTER TABLE chats RENAME TO talks", "ALTER TABLE chats RENAME COLUMN title TO name", "ALTER TABLE chats DROP COLUMN title",
    "CREATE INDEX i ON chats(title)", "CREATE UNIQUE INDEX i ON chats(title)",
    "CREATE TRIGGER t AFTER INSERT ON chats BEGIN SELECT 1; END", "CREATE VIRTUAL TABLE f USING fts5(x)", "CREATE VIEW v AS SELECT 1", "CREATE TABLE copied AS SELECT * FROM chats",
    "ALTER TABLE chats ADD COLUMN x TEXT NOT NULL", "ALTER TABLE chats ADD COLUMN x TEXT REFERENCES repos(id)",
    "CREATE TABLE x (chat TEXT REFERENCES chats(id))", "PRAGMA user_version = 3",
    "/* only a new table */ CREATE TABLE x (a); -- and\n UPDATE chats SET title = 'CREATE TABLE y (b)'",
  ])("aren't taken for that when they do more: %s", up => expect(objections(up)).not.toEqual([]));

  it.each([
    "CREATE TABLE x (a TEXT CHECK (a IN ('one', 'two;')), b INTEGER, PRIMARY KEY (a, b)); CREATE UNIQUE INDEX i ON x(b)",
    "CREATE TABLE x (chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, other TEXT) WITHOUT ROWID",
    "ALTER TABLE chats ADD COLUMN x INTEGER NOT NULL DEFAULT 0; ALTER TABLE chats ADD y TEXT",
  ])("are taken for that when they only add: %s", up => expect(objections(up)).toEqual([]));

  it("never change once they are on main: a Mac that ran one keeps what it did, and two different ones must not share a number", () => {
    const seen = MIGRATIONS.map(({ version, name, up }) => `${version} ${createHash("sha256").update(JSON.stringify([name, up])).digest("hex").slice(0, 12)}`);
    // A new step adds its line here. Any other difference is a step that somebody has changed or renumbered.
    expect(seen).toMatchInlineSnapshot(`
      [
        "1 9ffe329ef3e1",
        "2 0ba899d79a3a",
        "3 aa78db155c18",
        "4 aedf233bd366",
        "5 8399812cc9bb",
        "6 201901a02a69",
        "7 106ed14effc5",
        "8 1f6556893ea2",
        "9 5f64c02b9fa8",
        "10 4e633f2653ba",
        "11 d64195f54ef8",
        "12 5147e1dd18d1",
        "13 44089f924bec",
        "14 218dffc94729",
        "15 4f0bde5f5598",
        "16 2ea5986bb92f",
        "17 33815bf91796",
        "18 f9c75a1e8793",
        "19 c263a184741e",
        "20 413944164a02",
        "21 3c7a39332bbf",
        "22 14ee04d1c254",
        "23 06e36b9030e5",
        "24 781dba15b2f7",
        "25 0e790c3d7c6f",
        "26 96a90f2e6f53",
        "27 8c54c28f20e2",
        "28 bef3ededf3b4",
        "29 0297f733c0b2",
        "30 130af000587f",
        "31 c6faf39e68c1",
        "32 17cd3e87ed1d",
        "33 129e0031fbab",
        "34 b07109fd3b99",
        "35 47bfd948b8c9",
        "36 6925a418a507",
        "37 c5cd552d90dc",
        "38 5d8871bf0003",
        "39 2b085132cc59",
        "40 f8351b93c0ee",
        "41 e699475cf946",
        "42 3482e38e182a",
        "43 5ee62c38a68d",
        "44 34c9d8c45afa",
        "45 7dc8ad2f1be5",
        "46 1008356d3b7e",
        "47 a244a21415bb",
        "48 180a1d6dfa16",
        "49 6ec4d94f79d9",
        "50 58da6f474645",
        "51 f010bb948c23",
        "52 0095908ff4d0",
        "53 69cc7944c4ad",
        "54 e03bf1fe1d5a",
        "55 76b4b4efda55",
        "56 aa9d86bb4b96",
        "57 edf275ea05b7",
        "58 2063c779e0a1",
      ]
    `);
  });
});
