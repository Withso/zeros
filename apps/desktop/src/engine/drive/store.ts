import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openZerosDb } from "../db/database";
import { zerosDataDir } from "../db/paths";
import { DriveBlobs, digest, snapshot, readSource, type BlobInfo } from "./blobs";
import { mergeLines, maxTextBytes } from "./merge";
import { checkPath, DriveError, maxBytes, pathKey } from "./names";
import { availableName, checkRoom, resolveDrive } from "./projects";
import { prune, sizes } from "./retention";

export interface Writer {
  who: "person" | "agent" | "app";
  author?: string;
  chatId?: string;
  workspaceId?: string;
}
export interface Version extends BlobInfo {
  id: string;
  file_id: string;
  number: number;
  kind: "saved" | "merged" | "beside" | "deleted" | "restored";
  parent_id: string | null;
  second_parent_id: string | null;
  who: Writer["who"];
  author: string | null;
  chat_id: string | null;
  workspace_id: string | null;
  created_at: number;
  replaced_at: number | null;
}
export interface Entry extends Version {
  path: string;
  deleted_at: number | null;
}
type Db = Database.Database;
const entries = "SELECT v.*,f.path,f.deleted_at FROM drive_files f JOIN drive_versions v ON v.id=f.newest_id";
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

class DriveStore {
  constructor(
    private readonly db: Db,
    private readonly blobs: DriveBlobs,
  ) {}
  // Blob IO must never hold the shared engine database in a transaction.
  // Serialize through publication so another save or collection can't pass it.
  private tail: Promise<void> = Promise.resolve();
  private enqueue<T>(work: () => T | Promise<T>) {
    const result = this.tail.then(work);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  project(canonicalId: string, organization: string | null = null) {
    return this.enqueue(() => this.db.transaction(() => resolveDrive(this.db, canonicalId, organization))());
  }
  details(drive: string) {
    return this.db.prepare("SELECT id, organization_id, name, finder_name FROM drives WHERE id=?").get(drive) as
      | { id: string; organization_id: string | null; name: string; finder_name: string }
      | undefined;
  }
  list(drive: string, bin = false) {
    return this.db
      .prepare(
        entries + " WHERE f.drive_id=? AND f.deleted_at IS " + (bin ? "NOT NULL" : "NULL") + " ORDER BY f.path_key",
      )
      .all(drive) as Entry[];
  }
  history(file: string) {
    return this.db.prepare("SELECT * FROM drive_versions WHERE file_id=? ORDER BY number DESC").all(file) as Version[];
  }
  private version(id: string) {
    const version = this.db.prepare("SELECT * FROM drive_versions WHERE id=?").get(id) as Version | undefined;
    if (!version) throw new DriveError("This version is no longer available.");
    return version;
  }
  private head(file: string, drive: string) {
    const entry = this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(file, drive) as Entry | undefined;
    if (!entry) throw new DriveError("This file is no longer available.");
    return entry;
  }
  read(id: string) {
    return this.enqueue(() => this.blobs.read(this.version(id)));
  }
  sizes(scope: Parameters<typeof sizes>[1]) {
    return sizes(this.db, scope);
  }

  copy(place: string, file: string) {
    return this.db
      .prepare("SELECT version_id,bytes,mtime_ms FROM drive_copies WHERE place=? AND file_id=?")
      .get(place, file) as { version_id: string; bytes: number; mtime_ms: number } | undefined;
  }
  recordCopy(place: string, id: string, mtimeMs: number) {
    const version = this.version(id);
    this.db
      .prepare(
        `INSERT INTO drive_copies(place,file_id,version_id,bytes,mtime_ms) VALUES (?,?,?,?,?)
      ON CONFLICT(place,file_id) DO UPDATE SET version_id=excluded.version_id,bytes=excluded.bytes,mtime_ms=excluded.mtime_ms`,
      )
      .run(place, version.file_id, id, version.bytes, mtimeMs);
  }

  private append(
    file: string,
    number: number,
    blob: BlobInfo,
    kind: Version["kind"],
    parent: string | null,
    writer: Writer,
    second: string | null = null,
  ) {
    const id = randomUUID(),
      now = Date.now();
    this.db
      .prepare("UPDATE drive_versions SET replaced_at=? WHERE id=(SELECT newest_id FROM drive_files WHERE id=?)")
      .run(now, file);
    this.db
      .prepare(
        `INSERT INTO drive_versions(id,file_id,number,sha256,bytes,parent_id,second_parent_id,kind,who,author,chat_id,workspace_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        file,
        number,
        blob.sha256,
        blob.bytes,
        parent,
        second,
        kind,
        writer.who,
        writer.author ?? null,
        writer.chatId ?? null,
        writer.workspaceId ?? null,
        now,
      );
    this.db
      .prepare("UPDATE drive_files SET newest_id=?, deleted_at=? WHERE id=?")
      .run(id, kind === "deleted" ? now : null, file);
    return this.version(id);
  }
  private create(drive: string, path: string) {
    checkRoom(this.db, drive);
    const file = randomUUID();
    this.db
      .prepare("INSERT INTO drive_files(id,drive_id,path,path_key,newest_id) VALUES (?,?,?,?,'')")
      .run(file, drive, path, pathKey(path));
    return file;
  }
  private freeName(drive: string, path: string, writer: Writer) {
    return availableName(this.db, drive, path, writer.author ?? writer.who, Date.now());
  }
  private revive(drive: string, head: Entry, writer: Writer) {
    if (head.deleted_at === null) return;
    checkRoom(this.db, drive);
    const path = this.freeName(drive, head.path, writer);
    this.db.prepare("UPDATE drive_files SET path=?,path_key=? WHERE id=?").run(path, pathKey(path), head.file_id);
  }
  saveFile(drive: string, root: string, path: string, base: string | null, writer: Writer) {
    return this.enqueue(async () => this.write(drive, checkPath(path), await readSource(root, path), base, writer));
  }
  async save(drive: string, path: string, data: Uint8Array, base: string | null, writer: Writer) {
    if (data.length > maxBytes) throw new DriveError("Drive files can be at most 100 MB.");
    return this.enqueue(async () => this.write(drive, checkPath(path), await snapshot(data), base, writer));
  }
  private async write(drive: string, path: string, data: Uint8Array, base: string | null, writer: Writer) {
    const key = pathKey(path);
    const start = base
      ? (this.db
          .prepare(
            `SELECT v.* FROM drive_versions v JOIN drive_files f ON f.id=v.file_id
      WHERE v.id=? AND f.drive_id=? AND f.path_key=?`,
          )
          .get(base, drive, key) as Version | undefined)
      : null;
    const head = start
      ? this.head(start.file_id, drive)
      : (this.db.prepare(entries + " WHERE f.drive_id=? AND f.path_key=? AND f.deleted_at IS NULL").get(drive, key) as
          | Entry
          | undefined);
    const hash = await digest(data, true);
    if (head?.deleted_at === null) {
      if (hash === head.sha256) return { ...head, saved: head };
      const prior = this.db
        .prepare(
          "SELECT * FROM drive_versions WHERE file_id=? AND parent_id IS ? AND sha256=? AND kind='saved' LIMIT 1",
        )
        .get(head.file_id, base, hash) as Version | undefined;
      if (prior) return { ...head, saved: prior };
    }
    if (!head) {
      checkRoom(this.db, drive);
      if (this.freeName(drive, path, writer) !== path)
        throw new DriveError("Another file or folder already uses this path.");
    }
    const saved = await this.blobs.put(data, hash);
    const result = (version: Version) => ({ ...this.head(version.file_id, drive), saved: version });
    if (!head)
      return this.db.transaction(() =>
        result(this.append(this.create(drive, path), 1, saved, "saved", base, writer)),
      )();
    const file = head.file_id;
    const stale = head.deleted_at === null && base !== head.id;
    let merged: BlobInfo | null = null;
    if (stale && start && start.kind !== "deleted" && Math.max(start.bytes, head.bytes, data.length) <= maxTextBytes) {
      const original = await this.blobs.read(start).catch(() => null);
      const current = original && (await this.blobs.read(head).catch(() => null));
      const combined = original && current && mergeLines(original, current, data);
      if (combined) merged = await this.blobs.put(combined);
    }
    return this.db.transaction(() => {
      this.revive(drive, head, writer);
      if (merged) {
        const branch = this.append(file, head.number + 1, saved, "saved", base, writer);
        this.append(file, head.number + 2, merged, "merged", head.id, writer, branch.id);
        return result(branch);
      }
      if (stale) {
        const sibling = availableName(this.db, drive, head.path, head.author ?? head.who, head.created_at);
        this.append(this.create(drive, sibling), 1, head, "beside", head.id, {
          who: head.who,
          author: head.author ?? undefined,
          chatId: head.chat_id ?? undefined,
          workspaceId: head.workspace_id ?? undefined,
        });
      }
      return result(this.append(file, head.number + 1, saved, "saved", base, writer));
    })();
  }
  delete(drive: string, file: string, base: string, writer: Writer) {
    return this.enqueue(() =>
      this.db.transaction(() => {
        const head = this.head(file, drive);
        if (head.deleted_at !== null || head.id !== base) return null;
        return this.append(file, head.number + 1, head, "deleted", base, writer);
      })(),
    );
  }
  restore(drive: string, id: string, writer: Writer) {
    return this.enqueue(async () => {
      const original = this.version(id);
      const head = this.head(original.file_id, drive);
      await this.blobs.read(original);
      return this.db.transaction(() => {
        this.revive(drive, head, writer);
        return this.append(head.file_id, head.number + 1, original, "restored", id, writer);
      })();
    });
  }
  cleanup(signal?: AbortSignal) {
    return this.enqueue(async () => {
      if (signal?.aborted) return;
      const now = Date.now();
      await prune(this.db, now, signal);
      const used = this.db.prepare("SELECT 1 FROM drive_versions WHERE sha256=? LIMIT 1");
      await this.blobs.collect(now - 3600000, (hash) => !!used.get(hash), signal);
    });
  }
}
