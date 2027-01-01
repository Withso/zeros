import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fstatSync, lstatSync, type Stats } from "node:fs";
import { checkPath, pathKey } from "@zeros/protocol/drive/names";
import type { Entry } from "@zeros/protocol/drive/decide";
import { openBoundedDirectorySync } from "./directory";

type Value = string | number | Uint8Array | null;
interface Statement {
  get(...values: Value[]): unknown;
  all(...values: Value[]): unknown[];
  run(...values: Value[]): void;
}
// The desktop development bundle is CommonJS. Load SQLite only when
// the host actually opens a machine journal.
function sqlite() {
  return createRequire(typeof __filename === "string" ? __filename : import.meta.url)("node:sqlite") as {
    DatabaseSync: new (
      path: string,
      options?: { readOnly: boolean },
    ) => { exec(sql: string): void; prepare(sql: string): Statement; close(): void };
  };
}
export const inline = 65536;
export type Head = Entry & { packed?: boolean; text?: string; base64?: string };
export type Copy = { path: string; id: string; file: string; hash: string; size: number; original: Uint8Array | null };
export type Save = {
  n: number;
  place: string;
  k: string;
  path: string;
  target: string;
  uuid: string;
  hash: string | null;
  size: number;
  base: string | null;
  file: string | null;
};
export type Pending = Pick<Save, "n" | "uuid" | "hash">;
export function payload(head: Head) {
  if (head.text !== undefined) return Buffer.from(head.text);
  if (head.base64 !== undefined) return Buffer.from(head.base64, "base64");
}
export function verify(head: Head, data: Buffer) {
  if (head.bytes !== data.length || createHash("sha256").update(data).digest("hex") !== head.sha256)
    throw Error("Invalid Drive content");
}

// Read only the totals of sleeping Drives. Never open a new journal for them.
export function journalUsage(directory: string, drive: string) {
  try {
    const held = openBoundedDirectorySync(directory);
    try {
      const path = join(held.path, createHash("sha256").update(drive).digest("hex") + ".sqlite");
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) return;
      const db = new (sqlite().DatabaseSync)(path, { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT EXISTS(SELECT 1 FROM saves) AS pending, coalesce(sum(size),0) AS bytes FROM copies WHERE place='finder'",
          )
          .get() as { pending: number; bytes: number };
      } finally {
        db.close();
      }
    } finally {
      held.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

// One private database per room. A head is an obligation to reconcile, never
// proof that a particular directory has received the file.
export class Journal {
  private readonly db;
  private readonly statements = new Map<string, Statement>();
  private remembering?: NodeJS.Timeout;
  constructor(
    directory: string,
    drive: string,
    private places = 1,
  ) {
    const held = openBoundedDirectorySync(directory, true, 0o700);
    try {
      if (fstatSync(held.fd).mode & 0o077) throw Error("Drive state needs a private directory");
      const path = join(held.path, createHash("sha256").update(drive).digest("hex") + ".sqlite");
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (info && (!info.isFile() || info.nlink !== 1)) throw Error("Invalid Drive state");
      this.db = new (sqlite().DatabaseSync)(path);
    } finally {
      held.close();
    }
    this.db.exec(`
      PRAGMA auto_vacuum=FULL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS cursor(sign TEXT,counter INTEGER);
      CREATE TABLE IF NOT EXISTS heads(k TEXT PRIMARY KEY, change INTEGER, value TEXT) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS identity ON heads(json_extract(value,'$.file_id'));
      CREATE TABLE IF NOT EXISTS copies(place TEXT,k TEXT,path TEXT,id TEXT,file TEXT,hash TEXT,size INTEGER,original BLOB,PRIMARY KEY(place,k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS saves(n INTEGER PRIMARY KEY,place TEXT,k TEXT,path TEXT,uuid TEXT,hash TEXT,size INTEGER,base TEXT,file TEXT,data BLOB);
      CREATE TABLE IF NOT EXISTS installing(place TEXT,k TEXT,device INTEGER,inode INTEGER,id TEXT,file TEXT,hash TEXT,PRIMARY KEY(place,k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS sent(uuid TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS routes(uuid TEXT PRIMARY KEY,path TEXT NOT NULL) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS release_route AFTER DELETE ON sent
        BEGIN DELETE FROM routes WHERE uuid=old.uuid; END;
      CREATE TABLE IF NOT EXISTS stamps(place TEXT,k TEXT,id TEXT,stamp TEXT,PRIMARY KEY(place,k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS detached(uuid TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS evicted(place TEXT,k TEXT,id TEXT,PRIMARY KEY(place,k)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS originals(hash TEXT PRIMARY KEY,data BLOB NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_content ON copies(hash);
      CREATE TRIGGER IF NOT EXISTS forget_original AFTER DELETE ON copies
        BEGIN DELETE FROM originals WHERE hash=old.hash AND NOT EXISTS(SELECT 1 FROM copies WHERE hash=old.hash); END;
      CREATE TRIGGER IF NOT EXISTS replace_original AFTER UPDATE OF hash ON copies WHEN old.hash<>new.hash
        BEGIN DELETE FROM originals WHERE hash=old.hash AND NOT EXISTS(SELECT 1 FROM copies WHERE hash=old.hash); END;
      CREATE INDEX IF NOT EXISTS matching ON copies(k,id);
      CREATE INDEX IF NOT EXISTS pending ON saves(place,k,n);
    `);
    // What the files of a folder were before. The home folder that takes the
    // place of a Cloud machine's first one can show that. It comes minutes
    // after the start, so an hour is enough and the table can't grow for ever.
    // The conflict rule of an upsert replaces one in its triggers, so they ask.
    if (process.platform === "linux") {
      const keep = `NOT EXISTS(SELECT 1 FROM earlier WHERE place=old.place AND k=old.k AND hash=old.hash)
        BEGIN INSERT INTO earlier VALUES(old.place,old.k,old.id,old.file,old.hash,old.size); END;`;
      this.db.exec(`
      CREATE TEMP TABLE earlier(place TEXT,k TEXT,id TEXT,file TEXT,hash TEXT,size INTEGER,UNIQUE(place,k,hash));
      CREATE TEMP TRIGGER changed AFTER UPDATE OF hash ON main.copies WHEN old.hash<>new.hash AND ${keep}
      CREATE TEMP TRIGGER removed AFTER DELETE ON main.copies WHEN ${keep}`);
      this.remembering = setTimeout(() => {
        this.remembering = undefined;
        this.db.exec("DROP TRIGGER temp.changed; DROP TRIGGER temp.removed; DROP TABLE temp.earlier;");
      }, 3600000).unref();
    }
    // Older journals kept a base on each copy. Leave their column readable
    // and move the bytes atomically, including after a downgrade.
    if ((this.sql("PRAGMA user_version").get() as { user_version: number }).user_version < 1) {
      this.transaction(() =>
        this.db.exec(`
        INSERT OR IGNORE INTO originals SELECT hash,original FROM copies WHERE original IS NOT NULL;
        UPDATE copies SET original=NULL WHERE original IS NOT NULL;
        PRAGMA user_version=1;`),
      );
    }
  }
  close() {
    clearTimeout(this.remembering);
    this.db.close();
  }
  private sql(s: string) {
    let stmt = this.statements.get(s);
    if (!stmt) {
      stmt = this.db.prepare(s);
      this.statements.set(s, stmt);
    }
    return stmt;
  }
  private writing = false;
  transaction<T>(fn: () => T) {
    if (this.writing) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.writing = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.writing = false;
    }
  }
  cursor() {
    return this.sql("SELECT * FROM cursor").get() as { sign: string; counter: number } | undefined;
  }
  reset(rollback?: number) {
    // A crash during comparison must restart the walk, not trust a partial list.
    this.transaction(() => {
      // Only locally present heads beyond the rollback boundary need to
      // be offered again. Older omissions still mean remote deletion.
      if (rollback !== undefined)
        this.sql(
          `DELETE FROM copies WHERE EXISTS (
        SELECT 1 FROM heads h WHERE h.k=copies.k AND h.change>? AND json_extract(h.value,'$.id')=copies.id)`,
        ).run(rollback);
      this.db.exec("DELETE FROM cursor; DELETE FROM heads;");
    });
  }
  receive(files: Head[], cursor?: { sign: string; counter: number }) {
    const moved: string[] = [];
    this.transaction(() => {
      for (const f of files) {
        const key = pathKey(checkPath(f.path));
        const bytes = payload(f);
        if (bytes) verify(f, bytes);
        // The room coalesces changes. A sleeping machine may miss every
        // intermediate name, including the one just before a deletion.
        const old = this.sql(
          "DELETE FROM heads WHERE json_extract(value,'$.file_id')=? AND k<>? AND change<? RETURNING k",
        ).all(f.file_id, key, f.change) as { k: string }[];
        for (const row of old) moved.push(row.k);
        if (f.deleted_at !== null) {
          this.sql("DELETE FROM heads WHERE k=? AND change<=? AND json_extract(value,'$.file_id')=?").run(
            key,
            f.change,
            f.file_id,
          );
        } else
          this.sql(
            "INSERT INTO heads VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET change=excluded.change,value=excluded.value WHERE excluded.change>=heads.change",
          ).run(key, f.change, JSON.stringify(f));
      }
      if (cursor) {
        this.sql("DELETE FROM cursor").run();
        this.sql("INSERT INTO cursor VALUES(?,?)").run(cursor.sign, cursor.counter);
      }
    });
    return moved;
  }
  location(file: string) {
    const row = this.sql("SELECT k FROM heads WHERE json_extract(value,'$.file_id')=?").get(file) as
      | { k: string }
      | undefined;
    return row?.k;
  }
  head(key: string) {
    const row = this.sql("SELECT value FROM heads WHERE k=?").get(key) as { value: string } | undefined;
    return row && (JSON.parse(row.value) as Head);
  }
  keys(place: string, prefix = "") {
    // A subtree prefix ends in slash. Its next byte bounds both index scans.
    const rows = prefix
      ? this.sql(
          "SELECT k FROM heads WHERE k>=? AND k<? UNION SELECT k FROM copies WHERE place=? AND k>=? AND k<?",
        ).all(prefix, prefix.slice(0, -1) + "0", place, prefix, prefix.slice(0, -1) + "0")
      : this.sql("SELECT k FROM heads UNION SELECT k FROM copies WHERE place=?").all(place);
    return (rows as { k: string }[]).map((r) => r.k);
  }
  list() {
    return (
      this.sql("SELECT json_remove(value,'$.text','$.base64') value FROM heads").all() as { value: string }[]
    ).map((r) => JSON.parse(r.value) as Entry);
  }
  newestKeys() {
    return (this.sql("SELECT k FROM heads ORDER BY change DESC").all() as { k: string }[]).map((row) => row.k);
  }
  sizes(place: string) {
    return this.sql("SELECT k,size FROM copies WHERE place=?").all(place) as { k: string; size: number }[];
  }
  evict(place: string, k: string, id: string) {
    this.sql("INSERT OR REPLACE INTO evicted VALUES(?,?,?)").run(place, k, id);
  }
  evicted(place: string, k: string, id: string) {
    return !!this.sql("SELECT 1 FROM evicted WHERE place=? AND k=? AND id=?").get(place, k, id);
  }
  copies(place: string) {
    return (this.sql("SELECT count(*) n FROM copies WHERE place=?").get(place) as { n: number }).n;
  }
  copy(place: string, key: string) {
    return this.sql(
      "SELECT c.path,c.id,c.file,c.hash,c.size,coalesce(c.original,o.data) original FROM copies c LEFT JOIN originals o USING(hash) WHERE c.place=? AND c.k=?",
    ).get(place, key) as Copy | undefined;
  }
  stage(place: string, key: string, stat: Stats, head: Head) {
    this.sql("INSERT OR REPLACE INTO installing VALUES(?,?,?,?,?,?,?)").run(
      place,
      key,
      stat.dev,
      stat.ino,
      head.id,
      head.file_id,
      head.sha256,
    );
  }
  // A process may die after publishing but before recording the copy.
  // Neither an intent by itself nor a matching name proves delivery.
  recover(place: string, key: string, path: string, stat: Stats, hash: string, data: Buffer) {
    const intent = this.sql(
      "SELECT id,file FROM installing WHERE place=? AND k=? AND device=? AND inode=? AND hash=?",
    ).get(place, key, stat.dev, stat.ino, hash) as { id: string; file: string } | undefined;
    if (intent) {
      this.remember(place, key, path, intent.id, intent.file, hash, data.length, data.length <= inline ? data : null);
      return this.copy(place, key);
    }
  }
  stable(place: string, key: string, id: string, stat: Stats) {
    return !!this.sql("SELECT 1 FROM stamps WHERE place=? AND k=? AND id=? AND stamp=?").get(
      place,
      key,
      id,
      stamp(stat),
    );
  }
  confirmed(place: string, key: string, head: Head, stat: Stats) {
    if (Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) >= 2000)
      this.sql("INSERT OR REPLACE INTO stamps VALUES(?,?,?,?)").run(place, key, head.id, stamp(stat));
    if (
      (head.text !== undefined || head.base64 !== undefined) &&
      (this.sql("SELECT count(*) n FROM copies WHERE k=? AND id=?").get(key, head.id) as { n: number }).n >= this.places
    ) {
      this.sql("UPDATE heads SET value=json_remove(value,'$.text','$.base64') WHERE k=? AND change=?").run(
        key,
        head.change,
      );
    }
  }
  cached(key: string, id: string) {
    const row = this.sql(
      "SELECT coalesce(c.original,o.data) original FROM copies c LEFT JOIN originals o USING(hash) WHERE c.k=? AND c.id=? AND coalesce(c.original,o.data) IS NOT NULL LIMIT 1",
    ).get(key, id) as { original: Uint8Array } | undefined;
    if (row) return Buffer.from(row.original);
  }
  remember(
    place: string,
    key: string,
    path: string,
    id: string,
    file: string,
    hash: string,
    size: number,
    original: Uint8Array | null,
  ) {
    this.transaction(() => {
      if (original) this.sql("INSERT OR IGNORE INTO originals VALUES(?,?)").run(hash, original);
      this.sql(
        `INSERT INTO copies VALUES(?,?,?,?,?,?,?,NULL)
      ON CONFLICT(place,k) DO UPDATE SET path=excluded.path,id=excluded.id,file=excluded.file,
      hash=excluded.hash,size=excluded.size,original=NULL`,
      ).run(place, key, path, id, file, hash, size);
      this.sql("DELETE FROM evicted WHERE place=? AND k=?").run(place, key);
      this.sql("DELETE FROM installing WHERE place=? AND k=?").run(place, key);
    });
  }
  forget(place: string, k: string) {
    this.sql("DELETE FROM stamps WHERE place=? AND k=?").run(place, k);
    this.sql("DELETE FROM copies WHERE place=? AND k=?").run(place, k);
  }
  lost(place: string) {
    this.transaction(() => {
      this.sql("DELETE FROM evicted WHERE place=?").run(place);
      this.sql("DELETE FROM installing WHERE place=?").run(place);
      this.sql("DELETE FROM stamps WHERE place=?").run(place);
      this.sql("DELETE FROM sent WHERE uuid IN (SELECT uuid FROM saves WHERE place=? AND hash IS NULL)").run(place);
      this.sql("DELETE FROM copies WHERE place=?").run(place);
      this.sql("DELETE FROM saves WHERE place=? AND hash IS NULL").run(place);
      // Receipts for saves from the previous root must never create
      // evidence of publication in the replacement directory.
      this.sql("INSERT OR IGNORE INTO detached SELECT uuid FROM saves WHERE place=?").run(place);
    });
  }
  // A copy of the version a replaced folder shows: the one with these
  // bytes, or else the oldest, which an edit there may have started from.
  earlier(place: string, k: string, path: string, hash: string) {
    if (!this.remembering) return;
    const old = this.sql(
      "SELECT id,file,hash,size FROM earlier WHERE place=? AND k=? ORDER BY hash=? DESC,rowid LIMIT 1",
    ).get(place, k, hash) as Pick<Copy, "id" | "file" | "hash" | "size"> | undefined;
    if (!old) return;
    this.remember(place, k, path, old.id, old.file, old.hash, old.size, null);
    return this.copy(place, k);
  }
  // Receipts for these saves prove nothing about the folder that took the
  // place of ours, until each was found or put there.
  detach(place: string) {
    this.sql("INSERT OR IGNORE INTO detached SELECT uuid FROM saves WHERE place=?").run(place);
    return this.sql("SELECT k,path FROM saves WHERE place=? ORDER BY n").all(place) as { k: string; path: string }[];
  }
  // An edit in the new folder goes out behind a save from the first one.
  attach(uuid: string, edited = false) {
    if (edited)
      this.sql("INSERT OR IGNORE INTO sent SELECT uuid FROM saves WHERE uuid=? AND hash IS NOT NULL").run(uuid);
    else this.sql("DELETE FROM detached WHERE uuid=?").run(uuid);
  }
  latest(place: string, k: string) {
    return this.sql("SELECT n,uuid,hash FROM saves WHERE place=? AND k=? ORDER BY n DESC LIMIT 1").get(place, k) as
      | Pending
      | undefined;
  }
  // Persist the send boundary before handing a frame to the socket. Even
  // a crash before the reply must leave the same UUID bound to the same bytes.
  sending(saves: Save[]) {
    this.transaction(() => {
      for (const s of saves) {
        this.sql("INSERT OR IGNORE INTO sent VALUES(?)").run(s.uuid);
        if (s.target !== s.path) this.sql("INSERT OR IGNORE INTO routes VALUES(?,?)").run(s.uuid, s.target);
      }
    });
  }
  // A definite refusal leaves the base untouched. An edit made while
  // awaiting that answer can already be waiting behind this save.
  refused(s: Save) {
    return this.transaction(() => {
      this.sql("DELETE FROM sent WHERE uuid=?").run(s.uuid);
      if (!this.sql("SELECT 1 FROM saves WHERE place=? AND k=? AND n>?").get(s.place, s.k, s.n)) return false;
      this.sql("DELETE FROM detached WHERE uuid=?").run(s.uuid);
      this.sql("DELETE FROM saves WHERE n=? AND uuid=?").run(s.n, s.uuid);
      return true;
    });
  }
  cancelNew(place: string, key: string) {
    this.sql(
      "DELETE FROM saves WHERE place=? AND k=? AND base IS NULL AND uuid NOT IN sent AND uuid NOT IN detached",
    ).run(place, key);
  }
  enqueue(place: string, path: string, copy: Copy | undefined, data: Buffer | null, hash: string | null) {
    this.transaction(() => {
      this.sql(
        "DELETE FROM detached WHERE uuid IN (SELECT uuid FROM saves WHERE place=? AND k=? AND uuid NOT IN sent)",
      ).run(place, pathKey(path));
      this.sql("DELETE FROM saves WHERE place=? AND k=? AND uuid NOT IN sent").run(place, pathKey(path));
      this.sql("INSERT INTO saves(place,k,path,uuid,hash,size,base,file,data) VALUES(?,?,?,?,?,?,?,?,?)").run(
        place,
        pathKey(path),
        path,
        randomUUID(),
        hash,
        data?.length ?? 0,
        copy?.id ?? null,
        copy?.file ?? null,
        data,
      );
    });
  }
  get pending() {
    return (this.sql("SELECT count(*) n FROM saves").get() as { n: number }).n;
  }
  batch() {
    // Only the first edit has a known base. Its receipt supplies the
    // base of the next edit, even when the room merged the first one.
    return this.sql(
      // The first reply may already postdate a rename. Send its successor
      // to that file's current name while keeping the original disk path
      // for intake. Once sent, even the path is part of the save receipt.
      `SELECT n,place,k,path,uuid,hash,size,base,file,
      CASE WHEN uuid IN sent THEN coalesce((SELECT path FROM routes r WHERE r.uuid=s.uuid),s.path)
        WHEN file IS NULL THEN path
        ELSE coalesce((SELECT json_extract(value,'$.path') FROM heads WHERE json_extract(value,'$.file_id')=s.file),s.path)
      END AS target FROM saves s
      WHERE NOT EXISTS (SELECT 1 FROM saves p WHERE p.place=s.place AND p.k=s.k AND p.n<s.n) ORDER BY n`,
    ).all() as Save[];
  }
  bytes(save: Pick<Save, "n" | "uuid">) {
    const row = this.sql("SELECT data FROM saves WHERE uuid=? AND n=?").get(save.uuid, save.n) as { data: Uint8Array };
    return Buffer.from(row.data);
  }
  finish(s: Save, id: string | null) {
    this.transaction(() => {
      const { place, k } = s;
      if (!this.sql("SELECT 1 FROM saves WHERE n=? AND uuid=?").get(s.n, s.uuid)) return;
      const detached = this.sql("SELECT 1 FROM detached WHERE uuid=?").get(s.uuid);
      if (detached) this.sql("DELETE FROM detached WHERE uuid=?").run(s.uuid);
      const original = s.hash && s.size <= inline ? this.bytes(s) : null;
      this.sql("DELETE FROM sent WHERE uuid=?").run(s.uuid);
      this.sql("DELETE FROM saves WHERE n=?").run(s.n);
      if (id && s.hash) {
        const file = id.split(":")[0];
        if (!detached) this.remember(place, k, s.path, id, file, s.hash, s.size, original);
        this.sql("UPDATE saves SET base=?,file=? WHERE place=? AND k=?").run(id, file, place, k);
      } else {
        this.forget(place, k);
        this.sql("UPDATE saves SET base=NULL,file=NULL WHERE place=? AND k=?").run(place, k);
      }
    });
    if (!this.pending) this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
}
function stamp(s: Stats) {
  return [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":");
}
