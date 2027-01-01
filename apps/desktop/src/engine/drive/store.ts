import { localDriveEnabled } from "./availability";
import { deletionTargets, undoTargets } from "@zeros/protocol/drive/batch";
import { setImmediate } from "node:timers/promises";
import { driveChanged } from "./events";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { openZerosDb } from "../db/database";
import { zerosDataDir } from "../db/paths";
import { DriveBlobs, digest, snapshot, readSource } from "./blobs";
import { checkPath, DriveError, pathKey, Refusal } from "@zeros/protocol/drive/names";
import { names, resolveDrive, updateTotals } from "./projects";
import { group, prefix, readAddition, contributors } from "./additions";
import { batch, lastDeletion } from "./batch";
import { prune, sizes } from "./retention";
import type { Writer, Version, Entry } from "@zeros/protocol/drive/decide";
import {
  availableName,
  planRename,
  checkSize,
  prepare,
  combine,
  complete,
  needsGroupSnapshot,
  replay,
  localLimits,
  type Operation,
  type DriveView,
  type Receipt,
  type Answer,
} from "@zeros/protocol/drive/rules";

interface Mark {
  place: string;
  path: string;
  mtimeMs: number;
  ctimeMs: number;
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
  if (!localDriveEnabled()) return null;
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
    const result = ready.then(async () => {
      if (!key || key.startsWith("read:")) return work();
      const before = this.details(key)?.counter;
      try {
        return await work();
      } finally {
        if (this.details(key)?.counter !== before) driveChanged();
      }
    });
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
  history(file: string, limit = -1) {
    return this.db
      .prepare("SELECT * FROM drive_versions WHERE file_id=? ORDER BY number DESC LIMIT ?")
      .all(file, limit) as Version[];
  }
  historyCount(file: string) {
    return this.db.prepare("SELECT count(*) FROM drive_versions WHERE file_id=?").pluck().get(file) as number;
  }
  byNumber(file: string, number: string) {
    if (!/^[1-9]\d*$/.test(number)) return;
    return this.db.prepare("SELECT * FROM drive_versions WHERE file_id=? AND number=?").get(file, number) as
      | Version
      | undefined;
  }
  lookup(id: string) {
    return (
      (this.db.prepare("SELECT * FROM drive_versions WHERE id=?").get(id) as Version | undefined) ?? prefix(this.db, id)
    );
  }
  private version(id: string) {
    const version = this.lookup(id);
    if (!version) throw new Refusal("gone", "This version is no longer available.");
    return version;
  }
  head(file: string, drive: string) {
    const entry = this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(file, drive) as Entry | undefined;
    if (!entry) throw new Refusal("gone", "This file is no longer available.");
    return entry;
  }
  private contents(v: Version, preview = false) {
    if (v.kind === "added") return readAddition(this.db, this.blobs, v, preview);
    return preview ? this.blobs.preview(v) : this.blobs.read(v);
  }
  // Other version kinds reference standalone blobs. Materialize a group
  // once on a boundary, never on every short append.
  private async materialize(v: Version) {
    if (v.kind === "added") await this.blobs.put(await this.contents(v), v.sha256);
  }
  contributors(v: Version) {
    return contributors(this.db, v);
  }
  read(id: string) {
    return this.enqueue("read:" + id, () => this.contents(this.version(id)));
  }
  search(v: Version) {
    return v.kind === "added" ? readAddition(this.db, this.blobs, v, false, true) : this.blobs.search(v);
  }
  preview(id: string) {
    return this.enqueue("read:" + id, () => this.contents(this.version(id), true));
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
    return this.byKey(drive, pathKey(path));
  }
  private byKey(drive: string, key: string) {
    return this.db
      .prepare(entries + " WHERE f.drive_id=? AND f.path_key=? AND f.deleted_at IS NULL")
      .get(drive, key) as Entry | undefined;
  }
  private view(drive: string): DriveView {
    return {
      ...names(this.db, drive),
      renamed: (file, key, since) =>
        !!this.db
          .prepare("SELECT 1 FROM drive_renames WHERE file_id=? AND path_key=? AND change>?")
          .get(file, key, since),
      fileAt: (key) => this.byKey(drive, key),
      head: (file) => this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?").get(file, drive) as Entry | undefined,
      version: (id) => this.lookup(id),
      save: (id) => this.db.prepare("SELECT * FROM drive_saves WHERE save_id=?").get(id) as Receipt | undefined,
      prior: (file, base, hash) =>
        this.db
          .prepare(
            "SELECT * FROM drive_versions WHERE file_id=? AND parent_id IS ? AND sha256=? AND kind='saved' LIMIT 1",
          )
          .get(file, base, hash) as Version | undefined,
      group: (head) => group(this.db, head),
    };
  }

  private async apply(op: Operation, data?: Uint8Array, mark?: Mark, expected?: string): Promise<Answer> {
    const { drive, saveId } = op;
    const view = this.view(drive);
    const prepared = prepare(view, op, Date.now(), localLimits);
    if ("answer" in prepared) return prepared.answer;
    const { head, read, merge } = prepared;
    if (expected && head?.id !== expected) return { result: "kept", saved: null, newest: head ?? null };
    let current: Uint8Array | undefined, original: Uint8Array | undefined;
    if (merge) {
      original = await this.contents(merge.start).catch(() => undefined);
      if (original) current = await this.contents(merge.current).catch(() => undefined);
    }
    if (read) {
      current = await this.contents(read);
      if (op.operation !== "add" && read.kind === "added") await this.blobs.put(current, read.sha256);
    }
    const joined = data && combine(prepared, data, current, original);
    const combined =
      joined &&
      (joined.fragment
        ? { bytes: joined.bytes.length, sha256: await digest(joined.bytes, true) }
        : await this.blobs.put(joined.bytes));
    if (op.operation === "save" && (head?.sha256 !== op.content.sha256 || head.deleted_at !== null))
      await this.blobs.put(data!, op.content.sha256);
    const preparedAt = Date.now();
    if (head && needsGroupSnapshot(prepared, combined, preparedAt)) {
      if (current) await this.blobs.put(current, head.sha256);
      else await this.materialize(head);
    }
    return this.db.transaction(() => {
      const retried = replay(view, op, prepared.request);
      if (retried) return retried;
      const now = op.operation === "add" ? preparedAt : Date.now();
      const plan = complete(view, prepared, {
        now,
        counter: this.details(drive)!.counter,
        ids: { file: randomUUID(), first: randomUUID(), second: randomUUID() },
        combined,
        fragment: joined?.fragment,
      });
      const { rows, saved, result, paths, extend, receipt, addition, replaced, besideId } = plan;
      for (const row of rows) {
        const name = paths.get(row.file_id);
        if (name && row.file_id === head?.file_id) {
          this.db.prepare("UPDATE drive_files SET path=?,path_key=? WHERE id=?").run(name, pathKey(name), row.file_id);
        } else if (name) {
          this.db
            .prepare("INSERT INTO drive_files(id,drive_id,path,path_key,newest_id,change) VALUES (?,?,?,?,'',?)")
            .run(row.file_id, drive, name, pathKey(name), row.change);
        }
        if (extend) {
          this.db
            .prepare(
              `UPDATE drive_versions SET id=@id,sha256=@sha256,bytes=@bytes,who=@who,author=@author,chat_id=@chat_id,
          workspace_id=@workspace_id,created_at=@created_at,change=@change,save_id=@save_id,machine_id=@machine_id
          WHERE file_id=@file_id AND number=@number`,
            )
            .run(row);
        } else {
          this.db
            .prepare("UPDATE drive_versions SET replaced_at=? WHERE id=(SELECT newest_id FROM drive_files WHERE id=?)")
            .run(now, row.file_id);
          this.db
            .prepare(
              `INSERT INTO drive_versions(id,file_id,number,sha256,bytes,parent_id,second_parent_id,kind,who,author,chat_id,workspace_id,created_at,replaced_at,change,save_id,machine_id)
          VALUES (@id,@file_id,@number,@sha256,@bytes,@parent_id,@second_parent_id,@kind,@who,@author,@chat_id,@workspace_id,@created_at,@replaced_at,@change,@save_id,@machine_id)`,
            )
            .run(row);
        }
        if (addition) {
          const { baseHash, baseBytes, fragment } = addition;
          this.db
            .prepare(
              `INSERT INTO drive_additions(id,file_id,number,bytes,sha256,base_hash,base_bytes,fragment,snapshot)
            VALUES(?,?,?,?,?,?,?,?,?)`,
            )
            .run(
              row.id,
              row.file_id,
              row.number,
              row.bytes,
              row.sha256,
              baseHash,
              baseBytes,
              fragment,
              JSON.stringify(row),
            );
        }
        this.db
          .prepare("UPDATE drive_files SET newest_id=?,deleted_at=?,change=? WHERE id=?")
          .run(row.id, row.kind === "deleted" ? now : null, row.change, row.file_id);
      }
      if (rows.length) {
        this.db.prepare("UPDATE drives SET counter=counter+? WHERE id=?").run(rows.length, drive);
        const previous =
          head?.deleted_at === null && rows.some((row) => row.file_id === head.file_id) ? head : undefined;
        const live = rows.filter((row) => row.replaced_at === null && row.kind !== "deleted");
        updateTotals(
          this.db,
          drive,
          live.length - Number(!!previous),
          live.reduce((sum, row) => sum + row.bytes, 0) - (previous?.bytes ?? 0),
          now,
          rows.length,
        );
      }
      const file = receipt.file_id;
      this.db
        .prepare(
          "INSERT INTO drive_saves(save_id,drive_id,request,result,file_id,saved_id,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(saveId, drive, receipt.request, result, file, saved?.id ?? null, now);
      if (mark && saved) this.recordCopy(mark.place, saved.id, mark.mtimeMs, mark.path, mark.ctimeMs);
      return {
        result,
        saved: saved ? this.version(saved.id) : null,
        newest: this.head(file, drive),
        ...(replaced && { replaced }),
        ...(besideId && { beside: this.head(besideId, drive) }),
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
  rename(
    drive: string,
    path: string,
    name: string,
    folder: boolean,
    fileId?: string,
    moveOnDisk?: (next: string) => void,
  ) {
    return this.enqueue(
      drive,
      this.db.transaction(() => {
        const key = pathKey(path);
        const members = this.db
          .prepare(
            "SELECT id,path FROM drive_files WHERE drive_id=? AND deleted_at IS NULL AND " +
              (folder ? "path_key>=? AND path_key<?" : "path_key=?"),
          )
          .all(drive, ...(folder ? [key + "/", key + "0"] : [key])) as { id: string; path: string }[];
        if (fileId && (folder || members[0]?.id !== fileId || members[0].path !== path))
          throw new Refusal("gone", "The file has moved.");
        const plan = planRename(names(this.db, drive), path, name, folder, members, this.details(drive)!.counter);
        const move = this.db.prepare("UPDATE drive_files SET path=@path,path_key=@key,change=@change WHERE id=@file");
        const remember = this.db.prepare("INSERT OR REPLACE INTO drive_renames VALUES(@file,@oldKey,@change)");
        const finder = this.db.prepare("UPDATE drive_copies SET path=@path WHERE place=@place AND file_id=@file");
        for (const row of plan.moves) {
          move.run(row);
          remember.run(row);
          if (moveOnDisk) finder.run({ ...row, place: "finder:" + drive });
        }
        if (plan.moves.length) {
          this.db.prepare("UPDATE drives SET counter=? WHERE id=?").run(plan.counter, drive);
          updateTotals(this.db, drive, 0, 0, Date.now(), plan.moves.length);
        }
        moveOnDisk?.(plan.path);
        return { path: plan.path, count: plan.moves.length };
      }),
    );
  }
  create(drive: string, path: string) {
    return this.attempt(
      drive,
      () => {
        if (names(this.db, drive).taken(pathKey(path), true))
          throw new Refusal("taken", "Another file or folder uses this name.");
        return this.write(
          drive,
          checkPath(path),
          Buffer.alloc(0),
          null,
          { who: "person" },
          randomUUID(),
          undefined,
          "explicit",
        );
      },
      () => this.byPath(drive, path),
    );
  }
  upload(drive: string, path: string, data: Uint8Array, replace?: string, keepBoth = false) {
    return this.attempt(
      drive,
      async () => {
        path = checkPath(path);
        if (keepBoth) path = availableName(this.view(drive), path, "person", Date.now());
        const head = this.byPath(drive, path);
        if (head?.id !== replace) {
          if (head && head.sha256 === (await digest(data, true))) return { result: "same", saved: head, newest: head };
          throw new Refusal("taken", "The file changed.");
        }
        return this.write(drive, path, data, replace ?? null, { who: "person" }, randomUUID(), undefined, "explicit");
      },
      () => this.byPath(drive, path),
    );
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
        checkSize("save", data.length, localLimits);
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
    const content = { sha256: await digest(data, true), bytes: data.length };
    return this.apply({ operation: "save", drive, path, base, writer, saveId, mode, content }, data, mark);
  }
  add(drive: string, path: string, input: Uint8Array, writer: Writer, saveId: string) {
    return this.attempt(
      drive,
      async () => {
        path = checkPath(path);
        checkSize("add", input.byteLength, localLimits);
        const data = Buffer.from(input);
        const content = { sha256: await digest(data, true), bytes: data.length };
        return this.apply({ operation: "add", drive, path, writer, saveId, content }, data);
      },
      () => this.byPath(drive, path),
    );
  }
  lastDeletion(drive: string) {
    return lastDeletion(this.db, drive);
  }
  deleteMany(
    drive: string,
    targets: { file: string; base: string }[],
    writer: Writer,
    stillOwned?: () => Promise<boolean>,
  ) {
    return this.deleteSelection(drive, targets, writer, stillOwned).then((result) => result.count);
  }
  deleteSelection(
    drive: string,
    targets: { file: string; base: string }[],
    writer: Writer,
    stillOwned?: () => Promise<boolean>,
    folder?: string,
  ) {
    return this.enqueue(drive, async () => {
      const expected = new Map(targets.map((t) => [t.file, t.base]));
      const heads: Entry[] = [];
      const skipped: { fileId: string; path: string }[] = [];
      const find = this.db.prepare(entries + " WHERE f.id=? AND f.drive_id=?");
      const selection = Array.from(expected, ([file, base]) => ({ file, base }));
      for (let i = 0; i < selection.length; i += 64) {
        if (i) await setImmediate();
        const chunk = selection.slice(i, i + 64);
        const found = new Map(chunk.map(({ file }) => [file, find.get(file, drive) as Entry | undefined]));
        const live = [...found.values()].filter((row): row is Entry => row?.deleted_at === null);
        const accepted = deletionTargets(live, chunk);
        heads.push(...accepted);
        for (const row of accepted) found.delete(row.file_id);
        for (const [fileId, row] of found) skipped.push({ fileId, path: row?.path ?? "" });
      }
      for (const head of heads) if (head.kind === "added") await this.materialize(head);
      if (stillOwned && !(await stillOwned())) return { count: 0, groupId: null, skipped };
      const { count, groupId } = await batch(this.db, drive, heads, writer, false, folder);
      return { count, groupId, skipped };
    });
  }
  async undo(drive: string, from: number, to: number, writer: Writer) {
    return (await this.undoDetails(drive, from, to, writer)).count;
  }
  undoDetails(drive: string, from: number, to: number, writer: Writer, groupId?: string) {
    return this.enqueue(drive, async () => {
      const heads = undoTargets(this.list(drive, true), from, to).filter((row) => !groupId || row.save_id === groupId);
      const verified = new Set<string>();
      for (const head of heads) {
        if (verified.has(head.sha256)) continue;
        await this.blobs.read(head);
        verified.add(head.sha256);
      }
      return batch(this.db, drive, heads, writer, true);
    });
  }
  delete(drive: string, file: string, base: string, writer: Writer, saveId: string) {
    return this.attempt(
      drive,
      () => this.apply({ operation: "delete", drive, file, base, writer, saveId }),
      () => this.view(drive).head(file),
    );
  }
  restore(drive: string, id: string, writer: Writer, saveId: string, expected?: string) {
    return this.attempt(
      drive,
      () => this.apply({ operation: "restore", drive, id, writer, saveId }, undefined, undefined, expected),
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
      const used = this.db.prepare(
        "SELECT 1 FROM drive_versions WHERE sha256=? UNION ALL SELECT 1 FROM drive_additions WHERE base_hash=? LIMIT 1",
      );
      await this.blobs.collect(now - 3600000, (hash) => !!used.get(hash, hash), signal);
    });
  }
}
