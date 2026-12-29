import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openZerosDb } from "../db/database";
import { zerosDataDir } from "../db/paths";
import { DriveBlobs, digest, snapshot, readSource } from "./blobs";
import { mergeLines, maxTextBytes } from "./merge";
import { checkPath, DriveError, maxBytes, pathKey, Refusal, type RefusalCode } from "./names";
import { availableName, checkRoom, resolveDrive } from "./projects";
import { prune, sizes } from "./retention";
import { decide, type Writer, type Version, type Entry, type Edit, type Outcome } from "./decide";
export type { Writer, Version, Entry } from "./decide";

export type Answer = { replaced?: Entry; beside?: Entry; newest: Entry | null; saved: Version | null } & (
  | { result: Outcome }
  | { result: "refused"; code: RefusalCode }
);
interface Mark {
  place: string;
  path: string;
  mtimeMs: number;
  ctimeMs: number;
}
interface Request {
  drive: string;
  saveId: string;
  request: string;
  writer: Writer;
  base: string | null;
  mark?: Mark;
  explicit?: boolean;
}

type Db = Database.Database;
const entries = "SELECT v.*,f.path,f.deleted_at FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id";
export const changesQuery = `SELECT v.*,f.path,f.deleted_at,f.change AS path_change FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id
   WHERE f.drive_id=? AND f.change>?
   AND NOT EXISTS(SELECT 1 FROM drive_files newer WHERE newer.drive_id=f.drive_id AND newer.path_key=f.path_key AND newer.change>f.change
     AND (newer.deleted_at IS NULL OR f.deleted_at IS NOT NULL))
   AND (f.deleted_at IS NULL OR NOT EXISTS (SELECT 1 FROM drive_files live WHERE live.drive_id=f.drive_id AND live.path_key=f.path_key AND live.deleted_at IS NULL))
   ORDER BY f.change LIMIT ?`;
const stores = new WeakMap<Db, DriveStore>();

export function openDriveStore() {
  if (process.env.ZEROS_DRIVE_ENABLED !== "1" || process.env.ZEROS_HOST_PROFILE !== undefined) return null;
  const db = openZerosDb();
  let store = stores.get(db);
  if (!store) {
    store = new DriveStore(db, new DriveBlobs(zerosDataDir()));
    stores.set(db, store);
  }
  return store;
}

export class DriveStore {
  constructor(
    private readonly db: Db,
    private readonly blobs: DriveBlobs,
  ) {}
  // Serialize publication per Drive. Only collection needs the whole blob
  // store idle, since two Drives can reference the same bytes.
  private barrier = Promise.resolve();
  private tails = new Map<string, Promise<void>>();
  private enqueue<T>(key: string | null, work: () => T | Promise<T>) {
    const ready =
      key === null ? Promise.all([this.barrier, ...this.tails.values()]) : (this.tails.get(key) ?? this.barrier);
    const result = ready.then(work);
    const done = result.then(
      () => {},
      () => {},
    );
    if (key === null) {
      this.barrier = done;
      this.tails.clear();
    } else {
      this.tails.set(key, done);
      void done.then(() => {
        if (this.tails.get(key) === done) this.tails.delete(key);
      });
    }
    return result;
  }
  async project(canonicalId: string, organization: string | null = null): Promise<string> {
    await this.barrier;
    for (;;) {
      const resolved = this.db.transaction(() => resolveDrive(this.db, canonicalId, organization, this.tails))();
      if (typeof resolved === "string") return resolved;
      await resolved.wait;
    }
  }
  details(drive: string) {
    return this.db
      .prepare("SELECT id, organization_id, name, finder_name,counter,forgotten FROM drives WHERE id=?")
      .get(drive) as
      | {
          id: string;
          organization_id: string | null;
          name: string;
          finder_name: string;
          counter: number;
          forgotten: number;
        }
      | undefined;
  }
  list(drive: string, bin = false) {
    return this.db
      .prepare(
        entries + " WHERE f.drive_id=? AND f.deleted_at IS " + (bin ? "NOT NULL" : "NULL") + " ORDER BY f.path_key",
      )
      .all(drive) as Entry[];
  }
  changes(drive: string, since: number, limit: number) {
    const info = this.details(drive);
    if (!info) throw new DriveError("This Drive is unavailable.");
    if (!Number.isSafeInteger(since) || since < info.forgotten || since > info.counter)
      return { reset: true, entries: [], next: info.counter, more: false };
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Choose a positive page size.");
    const page = this.db.prepare(changesQuery).all(drive, since, limit + 1) as (Entry & { path_change: number })[];
    const rows = page.map(({ path_change, ...row }) => ({ ...row, change: path_change }));
    const more = rows.length > limit;
    if (more) rows.pop();
    return { reset: false, entries: rows, next: more ? rows.at(-1)!.change : info.counter, more };
  }
  history(file: string) {
    return this.db.prepare("SELECT * FROM drive_versions WHERE file_id=? ORDER BY number DESC").all(file) as Version[];
  }
  private version(id: string) {
    const version = this.db.prepare("SELECT * FROM drive_versions WHERE id=?").get(id) as Version | undefined;
    if (!version) throw new Refusal("gone", "This version is no longer available.");
    return version;
  }
  private head(file: string, drive: string) {
    const entry = this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(file, drive) as Entry | undefined;
    if (!entry) throw new Refusal("gone", "This file is no longer available.");
    return entry;
  }
  read(id: string) {
    return this.enqueue("read:" + id, () => this.blobs.read(this.version(id)));
  }
  preview(id: string) {
    return this.enqueue("read:" + id, () => this.blobs.preview(this.version(id)));
  }
  forgetCopy(place: string, file: string) {
    this.db.prepare("DELETE FROM drive_copies WHERE place=? AND file_id=?").run(place, file);
  }
  sizes(scope: Parameters<typeof sizes>[1]) {
    return sizes(this.db, scope);
  }

  copy(place: string, file: string) {
    return this.db
      .prepare("SELECT version_id,bytes,mtime_ms FROM drive_copies WHERE place=? AND file_id=?")
      .get(place, file) as { version_id: string; bytes: number; mtime_ms: number } | undefined;
  }
  recordCopy(place: string, id: string, mtimeMs: number, path: string | null = null, ctimeMs: number | null = null) {
    const version = this.version(id);
    this.db
      .prepare(
        `INSERT INTO drive_copies(place,file_id,version_id,bytes,mtime_ms,path,ctime_ms) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(place,file_id) DO UPDATE SET version_id=excluded.version_id,bytes=excluded.bytes,mtime_ms=excluded.mtime_ms,path=excluded.path,ctime_ms=excluded.ctime_ms`,
      )
      .run(place, version.file_id, id, version.bytes, mtimeMs, path, ctimeMs);
  }

  byPath(drive: string, path: string) {
    return this.db
      .prepare(entries + " WHERE f.drive_id=? AND f.path_key=? AND f.deleted_at IS NULL")
      .get(drive, pathKey(path)) as Entry | undefined;
  }
  private replay(req: Request): Answer | undefined {
    const { drive, saveId, request } = req;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(saveId))
      throw new TypeError("Use a random UUID for each save.");
    const done = this.db.prepare("SELECT * FROM drive_saves WHERE save_id=?").get(saveId) as
      | { drive_id: string; request: string; file_id: string; result: Outcome; saved_id: string | null }
      | undefined;
    if (!done) return;
    if (done.drive_id !== drive || done.request !== request)
      throw new Refusal("reused", "This save identifier was already used.");
    const newest = this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(done.file_id, drive) as
      | Entry
      | undefined;
    const saved = this.db.prepare("SELECT * FROM drive_versions WHERE id=?").get(done.saved_id) as Version | undefined;
    return { result: done.result, newest: newest ?? null, saved: saved ?? null };
  }
  private commit(req: Request, edit: Edit, path: string, head?: Entry): Answer {
    const { drive, writer, saveId, mark } = req;
    return this.db.transaction(() => {
      const replay = this.replay(req);
      if (replay) return replay;
      const now = Date.now();
      const counter = this.details(drive)!.counter;
      const { rows, saved, result } = decide({
        ...req,
        head,
        edit,
        now,
        counter,
        ids: { file: randomUUID(), first: randomUUID(), second: randomUUID() },
      });
      if (rows.length && head?.deleted_at != null) {
        checkRoom(this.db, drive);
        const free = availableName(this.db, drive, head.path, writer.author ?? writer.who, now);
        this.db.prepare("UPDATE drive_files SET path=?,path_key=? WHERE id=?").run(free, pathKey(free), head.file_id);
      }
      for (const row of rows) {
        if (row.number === 1) {
          checkRoom(this.db, drive);
          const name =
            row.kind === "beside"
              ? availableName(
                  this.db,
                  drive,
                  path,
                  row.author ?? row.who,
                  row.parent_id === head!.id ? head!.created_at : now,
                )
              : path;
          this.db
            .prepare("INSERT INTO drive_files(id,drive_id,path,path_key,newest_id,change) VALUES (?,?,?,?,'',?)")
            .run(row.file_id, drive, name, pathKey(name), row.change);
        }
        this.db
          .prepare("UPDATE drive_versions SET replaced_at=? WHERE id=(SELECT newest_id FROM drive_files WHERE id=?)")
          .run(now, row.file_id);
        this.db
          .prepare(
            `INSERT INTO drive_versions(id,file_id,number,sha256,bytes,parent_id,second_parent_id,kind,who,author,chat_id,workspace_id,created_at,replaced_at,change,save_id,machine_id)
          VALUES (@id,@file_id,@number,@sha256,@bytes,@parent_id,@second_parent_id,@kind,@who,@author,@chat_id,@workspace_id,@created_at,@replaced_at,@change,@save_id,@machine_id)`,
          )
          .run(row);
        this.db
          .prepare("UPDATE drive_files SET newest_id=?,deleted_at=?,change=? WHERE id=?")
          .run(row.id, row.kind === "deleted" ? now : null, row.change, row.file_id);
      }
      if (rows.length) this.db.prepare("UPDATE drives SET counter=counter+? WHERE id=?").run(rows.length, drive);
      const file = head?.file_id ?? saved!.file_id;
      this.db
        .prepare(
          "INSERT INTO drive_saves(save_id,drive_id,request,result,file_id,saved_id,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(saveId, drive, req.request, result, file, saved?.id ?? null, now);
      if (mark && saved) this.recordCopy(mark.place, saved.id, mark.mtimeMs, mark.path, mark.ctimeMs);
      return {
        result,
        saved: saved ? this.version(saved.id) : null,
        newest: this.head(file, drive),
        ...(req.explicit && result === "saved" && head?.deleted_at === null && { replaced: head }),
        ...(req.explicit && result === "both" && { beside: this.head(rows[0].file_id, drive) }),
      };
    })();
  }
  private attempt(drive: string, work: () => Promise<Answer> | Answer, latest: () => Entry | undefined) {
    return this.enqueue(drive, async (): Promise<Answer> => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        return { result: "refused", code: error.code, saved: null, newest: latest() ?? null };
      }
    });
  }
  saveFile(
    drive: string,
    root: string,
    path: string,
    base: string | null,
    writer: Writer,
    saveId: string,
    mark?: Mark,
  ) {
    return this.attempt(
      drive,
      async () => this.write(drive, checkPath(path), await readSource(root, path), base, writer, saveId, mark),
      () => this.byPath(drive, path),
    );
  }
  save(
    drive: string,
    path: string,
    data: Uint8Array,
    base: string | null,
    writer: Writer,
    saveId: string,
    mark?: Mark,
    mode?: "explicit" | "before-delete",
  ) {
    return this.attempt(
      drive,
      async () => {
        if (data.length > maxBytes) throw new Refusal("size", "Drive files can be at most 100 MB.");
        return this.write(drive, checkPath(path), await snapshot(data), base, writer, saveId, mark, mode);
      },
      () => this.byPath(drive, path),
    );
  }
  private async write(
    drive: string,
    path: string,
    data: Uint8Array,
    base: string | null,
    writer: Writer,
    saveId: string,
    mark?: Mark,
    mode?: "explicit" | "before-delete",
  ) {
    const sha256 = await digest(data, true);
    const req = {
      drive,
      saveId,
      writer,
      base,
      mark,
      explicit: mode === "explicit",
      request: JSON.stringify(["save", path, base, sha256]),
    };
    const replay = this.replay(req);
    if (replay) return replay;
    if (mode === "explicit" && !base && this.byPath(drive, path))
      throw new Refusal("taken", "The Drive already has this file.");
    if (mode === "before-delete") {
      const current = this.byPath(drive, path);
      if (current?.id !== base) return { result: "kept" as const, saved: null, newest: current ?? null };
    }
    const start = base
      ? (this.db
          .prepare(
            `SELECT v.* FROM drive_versions v JOIN drive_files f ON f.id=v.file_id
      WHERE v.id=? AND f.drive_id=? AND f.path_key=?`,
          )
          .get(base, drive, pathKey(path)) as Version | undefined)
      : undefined;
    const head = start ? this.head(start.file_id, drive) : this.byPath(drive, path);
    if (!head) {
      checkRoom(this.db, drive);
      if (availableName(this.db, drive, path, writer.author ?? writer.who, Date.now()) !== path)
        throw new Refusal("taken", "Another file or folder already uses this path.");
    }
    const prior = head
      ? (this.db
          .prepare(
            "SELECT * FROM drive_versions WHERE file_id=? AND parent_id IS ? AND sha256=? AND kind='saved' LIMIT 1",
          )
          .get(head.file_id, base, sha256) as Version | undefined)
      : undefined;
    const edit: Edit = { operation: "save", start, prior, content: { sha256, bytes: data.length } };
    if (
      head?.deleted_at === null &&
      head.id !== base &&
      head.sha256 !== sha256 &&
      !prior &&
      start &&
      start.kind !== "deleted" &&
      start.sha256 !== head.sha256 &&
      Math.max(start.bytes, head.bytes, data.length) <= maxTextBytes
    ) {
      const original = await this.blobs.read(start).catch(() => null);
      const current = original && (await this.blobs.read(head).catch(() => null));
      const combined = original && current && mergeLines(original, current, data);
      if (combined) edit.merged = await this.blobs.put(combined);
    }
    if (head?.sha256 !== sha256 || head.deleted_at !== null) await this.blobs.put(data, sha256);
    return this.commit(req, edit, path, head);
  }
  delete(drive: string, file: string, base: string, writer: Writer, saveId: string) {
    const req = { drive, base, writer, saveId, request: JSON.stringify(["delete", file, base]) };
    return this.attempt(
      drive,
      () => {
        const replay = this.replay(req);
        if (replay) return replay;
        const head = this.head(file, drive);
        return this.commit(req, { operation: "delete", head }, head.path, head);
      },
      () => this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(file, drive) as Entry | undefined,
    );
  }
  restore(drive: string, id: string, writer: Writer, saveId: string) {
    const req = { drive, base: id, writer, saveId, request: JSON.stringify(["restore", id]) };
    return this.attempt(
      drive,
      async () => {
        const replay = this.replay(req);
        if (replay) return replay;
        const original = this.version(id);
        const head = this.head(original.file_id, drive);
        await this.blobs.read(original);
        return this.commit(req, { operation: "restore", original }, head.path, head);
      },
      () =>
        this.db
          .prepare(entries + " WHERE f.id=(SELECT file_id FROM drive_versions WHERE id=?) AND f.drive_id=?")
          .get(id, drive) as Entry | undefined,
    );
  }
  cleanup(signal?: AbortSignal) {
    return this.enqueue(null, async () => {
      if (signal?.aborted) return;
      const now = Date.now();
      await prune(this.db, now, signal);
      const used = this.db.prepare("SELECT 1 FROM drive_versions WHERE sha256=? LIMIT 1");
      await this.blobs.collect(now - 3600000, (hash) => !!used.get(hash), signal);
    });
  }
}
