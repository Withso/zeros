import { randomUUID } from "node:crypto";
import { join, basename, dirname } from "node:path";
import { rmdir } from "node:fs/promises";
import type Database from "better-sqlite3";
import { archiveDigest, type ArchivedDrive } from "./archive";
import { digest, readSource } from "./blobs";
import { inspect, mark, prepare, publish, readMark, removeVacant, reason, type Place, type Seen } from "./folder-io";
import { beside, pathKey, DriveError, Refusal } from "@zeros/protocol/drive/names";
import { maxTextBytes } from "@zeros/protocol/drive/merge";
import type { DriveStore } from "./store";
import type { Writer, Entry } from "@zeros/protocol/drive/decide";

interface Copy {
  file_id: string;
  version_id: string;
  path: string;
  target: string;
  bytes: number;
  mtime_ms: number;
  ctime_ms: number;
  sha256: string;
}
// Trust a changed filename only if this copy still has the spelling
// it started from in the store. A stale peer must accept a newer rename.
function changedSpelling(copy: Copy, path: string, key: string) {
  if (copy.path === path || key === "memory.md" || key === "agents.md") return false;
  const previous = basename(copy.path).normalize("NFC");
  return (
    previous !== basename(path).normalize("NFC") &&
    previous === basename(copy.target) &&
    pathKey(copy.target) === key
  );
}

export interface Options {
  writer: Writer;
  busy: () => boolean;
  end?: boolean;
  restore?: boolean;
  removing?: boolean;
  archive?: boolean;
  retry?: boolean;
}
export interface Intake {
  changed: boolean;
  stored?: ArchivedDrive;
}

export class Reconciler {
  private warned = new Set<string>();
  private missing = new Map<string, Map<string, number>>();
  constructor(
    private db: Database.Database,
    private store: DriveStore,
    private revisit: (place: Place, delay?: number) => void,
  ) {}
  private warn(place: Place) {
    if (!this.warned.has(place.key)) {
      this.warned.add(place.key);
      console.warn("[drive] Left a folder with a different owner or unsaved content in place.");
    }
  }
  private copies(place: Place) {
    const rows = this.db
      .prepare(
        `SELECT c.file_id,c.version_id,coalesce(c.path,f.path) path,f.path target,c.bytes,c.mtime_ms,c.ctime_ms,coalesce(v.sha256,a.sha256) sha256
   FROM drive_copies c JOIN drive_files f ON f.id=c.file_id
   LEFT JOIN drive_versions v ON v.id=c.version_id AND v.file_id=c.file_id
   LEFT JOIN drive_additions a ON a.id=c.version_id AND a.file_id=c.file_id
   WHERE c.place=? AND f.drive_id=? AND (v.id IS NOT NULL OR a.id IS NOT NULL)`,
      )
      .all(place.key, place.drive) as Copy[];
    return new Map(rows.map((c) => [pathKey(c.path), c]));
  }
  release(key: string) {
    this.missing.delete(key);
    this.db.prepare("DELETE FROM drive_copies WHERE place=?").run(key);
    this.db.prepare("DELETE FROM drive_refusals WHERE place=?").run(key);
  }
  refusals(key: string) {
    return this.db.prepare("SELECT path,reason FROM drive_refusals WHERE place=? ORDER BY path").all(key) as {
      path: string;
      reason: string;
    }[];
  }
  private remember(key: string, refused: Map<string, string>) {
    const before = new Map(this.refusals(key).map((row) => [row.path, row.reason]));
    if (!before.size && !refused.size) return;
    const put = this.db.prepare("INSERT OR REPLACE INTO drive_refusals VALUES (?,?,?)");
    const drop = this.db.prepare("DELETE FROM drive_refusals WHERE place=? AND path=?");
    this.db.transaction(() => {
      for (const [path, message] of refused) if (before.get(path) !== message) put.run(key, path, message);
      for (const path of before.keys()) if (!refused.has(path)) drop.run(key, path);
    })();
  }
  async sync(place: Place, opts: Options): Promise<Intake> {
    const result = { changed: false, stored: new Map<string, Awaited<ReturnType<typeof archiveDigest>>>() };
    const { root, drive, key } = place;
    if (!(await prepare(place))) return { changed: false };
    const owner = await readMark(root);
    const redirect = owner && owner.id !== drive;
    if (
      redirect &&
      !this.db.prepare("SELECT 1 FROM drive_redirects WHERE old_id=? AND drive_id=?").get(owner.id, drive)
    ) {
      this.warn(place);
      return { changed: false };
    }
    if (!owner) {
      if (place.retiring) {
        this.warn(place);
        return result;
      }
      await publish(root, mark, Buffer.from(drive), undefined, () => true);
    }
    const { files, refused, leftovers, directories } = await inspect(root, place.retiring).catch((error) => {
      if (error instanceof DriveError) this.remember(key, new Map([["", reason(error)]]));
      throw error;
    });
    let copies = this.copies(place);
    const missing = this.missing.get(key) ?? new Map<string, number>();
    this.missing.set(key, missing);
    for (const name of missing.keys()) if (!copies.has(name)) missing.delete(name);
    const reset =
      !owner || redirect || opts.restore || opts.removing || place.retiring || (!files.size && copies.size >= 2);
    const record = (id: string, path: string, stat: Seen["stat"]) =>
      this.store.recordCopy(key, id, stat.mtimeMs, path, stat.ctimeMs);
    const accepted = new Map<string, string>();
    // A case-sensitive disk can have both spellings. Neither is a
    // rename while both exist, regardless of directory listing order.
    const protectedPaths = new Set(Array.from(refused.keys(), pathKey));
    for (const [name, item] of files) {
      const { path, stat } = item;
      const copy = copies.get(name);
      missing.delete(name);
      if (protectedPaths.has(name)) continue;
      try {
        const match =
          copy && copy.bytes === stat.size && copy.mtime_ms === stat.mtimeMs && copy.ctime_ms === stat.ctimeMs;
        if (
          !match &&
          !opts.restore &&
          !opts.end &&
          !opts.archive &&
          !opts.removing &&
          Date.now() - stat.ctimeMs < 1000
        ) {
          this.revisit(place, 1050);
          protectedPaths.add(name);
          continue;
        }
        let marked = false;
        let version = match ? copy.version_id : null;
        if (!version || opts.archive || place.retiring) {
          const data = await readSource(root, path);
          const hash = await digest(data);
          version = copy?.sha256 === hash ? copy.version_id : null;
          let target = copy?.target ?? path;
          if (!version && opts.restore) {
            const previous = this.db
              .prepare(
                `SELECT v.id FROM drive_versions v JOIN drive_files f ON f.id=v.file_id
             WHERE f.drive_id=? AND f.path_key=? AND v.sha256=? ORDER BY v.number DESC LIMIT 1`,
              )
              .pluck()
              .get(drive, name, hash) as string | undefined;
            if (previous && (await digest(await this.store.read(previous))) === hash) version = previous;
            else if (this.db.prepare("SELECT 1 FROM drive_files WHERE drive_id=? AND path_key=?").get(drive, name)) {
              // A previously refused or uncaptured file may be the only copy.
              // Preserve it separately instead of publishing over the live name.
              const exists = this.db.prepare("SELECT 1 FROM drive_files WHERE drive_id=? AND path_key=?");
              target = beside(
                path,
                "archive",
                Date.now(),
                (candidate) => files.has(pathKey(candidate)) || !!exists.get(drive, pathKey(candidate)),
              );
            }
          }
          if (!version) {
            const saved = await this.store.save(
              drive,
              target,
              data,
              target === copy?.target ? copy.version_id : null,
              opts.writer,
              randomUUID(),
              { place: key, path, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs },
            );
            if (saved.result === "refused") throw new Refusal(saved.code, saved.code);
            if (!saved.saved) throw new DriveError("The saved version is unavailable.");
            version = saved.saved.id;
            marked = true;
            result.changed ||= saved.result !== "same";
          }
          if (opts.archive || place.retiring) {
            // A matching row alone isn't enough to omit a file from a backup.
            if ((await digest(await this.store.read(version))) === hash)
              result.stored.set(path, await archiveDigest(data, hash));
          }
        }
        if (
          copy &&
          !opts.restore &&
          !redirect &&
          !place.retiring &&
          changedSpelling(copy, path, name) &&
          this.store.lookup(version)?.file_id === copy.file_id
        ) {
          await this.store.rename(drive, copy.target, basename(path), false, copy.file_id);
          result.changed = true;
        }
        if (!marked && (!match || copy?.path !== path || version !== copy.version_id)) record(version, path, stat);
        accepted.set(name, version);
      } catch (error) {
        if (error instanceof Refusal) refused.set(path, error.code);
        else if (opts.archive || opts.end || opts.removing) {
          if (!opts.retry) throw error;
          this.revisit(place, 1500);
        } else this.revisit(place, 1500);
        protectedPaths.add(name);
      }
    }
    if (place.retiring) {
      if (leftovers || refused.size || result.stored.size !== files.size) {
        this.warn(place);
        this.remember(key, refused);
        return result;
      }
      for (const { path, stat } of files.values()) await publish(root, path, null, stat, () => true);
      for (const dir of directories) await rmdir(join(root, dir));
      await publish(root, mark, null, owner!.stat, () => true);
      await rmdir(root);
      this.release(key);
      this.db
        .prepare("UPDATE drive_redirects SET finder_name=NULL,finder_key=NULL WHERE old_id=?")
        .run(key.slice("finder:".length));
      return result;
    }
    if (redirect && !refused.size) await publish(root, mark, Buffer.from(drive), owner.stat, () => true);
    if (opts.archive) {
      const bytes = Buffer.from(redirect && refused.size ? owner!.id : drive);
      result.stored.set(mark, await archiveDigest(bytes, await digest(bytes)));
    }
    if (opts.restore || redirect) copies = this.copies(place);
    const removed: { file: string; base: string }[] = [];
    for (const [name, copy] of copies) {
      if (files.has(name)) continue;
      if (reset || [...protectedPaths].some((path) => name === path || name.startsWith(path + "/"))) {
        missing.delete(name);
        if (!opts.removing) this.store.forgetCopy(key, copy.file_id);
        continue;
      }
      const since = missing.get(name);
      if (!opts.end && (since === undefined || Date.now() - since < 5000)) {
        const first = since ?? Date.now();
        missing.set(name, first);
        this.revisit(place, 5050 - (Date.now() - first));
        continue;
      }
      // Removing a file fetched on demand only evicts that workspace's copy.
      // If we cannot verify the old bytes, leave the shared file alone too.
      if (place.workspace && !(await this.output(place, copy).catch(() => undefined))) {
        this.store.forgetCopy(key, copy.file_id);
        missing.delete(name);
        continue;
      }
      removed.push({ file: copy.file_id, base: copy.version_id });
      missing.delete(name);
    }
    if (removed.length) {
      const deleted = await this.store.deleteMany(
        drive,
        removed,
        opts.writer,
        async () => (await readMark(root))?.id === drive,
      );
      result.changed ||= deleted > 0;
      this.db.transaction(() => {
        for (const item of removed) this.store.forgetCopy(key, item.file);
      })();
    }
    if (!opts.removing) {
      const latest = this.store.list(drive);
      const byFile = new Map(latest.map((entry) => [entry.file_id, entry]));
      const moving = new Set<string>();
      const vacated = new Set<string>();
      const rememberParents = (path: string) => {
        for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) vacated.add(dir);
      };
      for (const [name, copy] of copies) {
        const item = files.get(name);
        const current = byFile.get(copy.file_id);
        if (
          current &&
          pathKey(current.path) === name &&
          (!item || basename(current.path) === basename(item.path).normalize("NFC"))
        )
          continue;
        if (current || this.store.head(copy.file_id, drive).who !== "person") rememberParents(item?.path ?? copy.path);
        // A copy is keyed by file ID. Publishing its new path too early
        // forgets the base still being edited under its former name.
        if (item && current) moving.add(copy.file_id);
        if (!item || protectedPaths.has(name) || opts.busy() || !accepted.has(name)) continue;
        // A merge can move this file to a free name. Never remove the old
        // working copy until its exact bytes are safe in the store.
        try {
          const version = accepted.get(name)!;
          if (!current || this.store.lookup(version)?.file_id === copy.file_id) {
            await this.store.read(version);
            await publish(root, item.path, null, item.stat, () => !opts.busy());
            if (!opts.busy()) {
              this.store.forgetCopy(key, copy.file_id);
              moving.delete(copy.file_id);
              files.delete(name);
              accepted.delete(name);
            }
          }
        } catch {
          this.revisit(place, 1500);
        }
      }
      for (const head of latest) {
        if (moving.has(head.file_id)) continue;
        const name = pathKey(head.path);
        const item = files.get(name);
        if (missing.has(name) || protectedPaths.has(name) || accepted.get(name) === head.id || (item && opts.busy()))
          continue;
        if (item && !accepted.has(name)) continue;
        const path = item?.path ?? head.path;
        try {
          const data = await this.output(place, head);
          if (!data) continue;
          const stat = await publish(root, path, data, item?.stat, () => !item || !opts.busy());
          if (stat) record(head.id, path, stat);
        } catch {
          this.revisit(place, 1500);
        }
      }
      if (!opts.busy())
        for (const dir of [...vacated].sort((a, b) => b.length - a.length))
          await removeVacant(root, dir).catch(() => this.revisit(place));
    }
    this.remember(key, refused);
    return result;
  }
  private async output(place: Place, entry: Entry | Copy) {
    if (place.workspace && entry.bytes > maxTextBytes) return;
    const data = await this.store.read("version_id" in entry ? entry.version_id : entry.id);
    if (place.workspace && (data.includes(0) || !isUtf8(data))) return;
    return data;
  }
}

function isUtf8(data: Uint8Array) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}
