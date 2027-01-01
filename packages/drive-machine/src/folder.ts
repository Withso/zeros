import { fstatSync, readdirSync, lstatSync, renameSync, watch, type Stats, type FSWatcher } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkPath, pathKey, DriveError } from "@zeros/protocol/drive/names";
import { digest, readSource } from "./blobs";
import { lookMs, openBoundedDirectorySync, resolveSystemPath } from "./directory";
import {
  absent,
  checkFolders,
  ignored,
  inspect,
  localStat,
  mark,
  publish,
  readMark,
  reason,
  removeVacant,
  same,
} from "./folder-io";
import { inline, payload, type Head, type Journal, type Pending } from "./journal";

export const automatic = 1_000_000;
const identity = (stat: { dev: bigint; ino: bigint }) => stat.dev + ":" + stat.ino;
async function folderAt(path: string) {
  const stat = await lstat(path, { bigint: true }).catch(() => undefined);
  return stat?.isDirectory() ? identity(stat) : "";
}
type Host = {
  requireEmpty?: boolean;
  finder?: import("./finder").FinderSpace;
  drive: string;
  db: Journal;
  shared: boolean;
  active: () => boolean;
  current: (key: string) => boolean;
  changed: () => void;
  send: (place: string, key: string) => void;
  fallback: () => void;
  download: (file: Head) => void;
};

export class Folder {
  private watchers = new Map<string, FSWatcher>();
  private spelling = new Map<string, string>();
  private settling = new Map<string, { first: number; since: number; stat: Stats }>();
  private disappeared = 0;
  degraded = false;
  private empty = new Map<string, number>();
  private missing = new Map<string, number>();
  private timers = new Map<string, NodeJS.Timeout>();
  private dirs = new Set<string>();
  private hints = new Map<string, string>();
  private paths = new Set<string>();
  private urgent = new Set<string>();
  readonly refused = new Map<string, string>();
  private reset = false;
  // The folder our watches hang on, and the one the last full scan went through.
  private held = "";
  private home = "";
  private looks = 0;
  // Files of a folder that took the place of ours, until each was compared with what we know.
  private replaced = new Set<string>();
  constructor(
    readonly place: string,
    readonly root: string,
    private host: Host,
  ) {}
  stop() {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
  private later(key: string, ms: number) {
    if (this.timers.has(key) || !this.host.active()) return;
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.touch(key);
      }, ms).unref(),
    );
  }
  touch(key: string, path?: string, bulk = false) {
    if (!bulk) this.urgent.add(key);
    if (path) this.hints.set(key, path);
    this.paths.add(key);
    this.host.changed();
  }
  private rebuild() {
    this.reset = true;
    this.host.changed();
  }
  private watch = (prefix: string) => {
    if (!this.host.active()) return;
    if (prefix) this.spelling.set(pathKey(prefix), prefix);
    if (this.watchers.has(prefix)) return;
    // On Linux a recursive Node watcher would hold watches for every file.
    const folder = join(this.root, prefix);
    const held = openBoundedDirectorySync(folder);
    if (!prefix && lookMs) {
      this.held = identity(fstatSync(held.fd, { bigint: true }));
      this.home ||= this.held;
    }
    try {
      // Node on a Mac reports nothing below the no-follow path. An event is only a hint, so the plain path is safe here.
      const target = process.platform === "darwin" ? resolveSystemPath(folder) : held.path;
      const watcher = watch(target, { persistent: false }, (_, name) => {
        if (!this.host.active()) return;
        if (!name || (!prefix && name === mark)) {
          this.rebuild();
          return;
        }
        if (ignored(name)) return;
        const path = prefix + name;
        let parent: ReturnType<typeof openBoundedDirectorySync> | undefined;
        try {
          parent = openBoundedDirectorySync(folder);
          checkPath(path);
          const stat = lstatSync(join(parent.path, name), { throwIfNoEntry: false });
          if (stat?.isDirectory() || this.watchers.has(path + "/")) {
            this.dirs.add(path);
            this.host.changed();
          } else this.touch(pathKey(path), path);
        } catch (e) {
          if (absent(e)) this.rebuild();
          else if (parent) this.refused.set(path, reason(e));
          // A link may have taken the folder's place. Never list the name of a file behind it.
          else if (prefix) this.refused.set(prefix.slice(0, -1), reason(e));
        } finally {
          parent?.close();
        }
      });
      watcher.on("error", () => {
        watcher.close();
        this.watchers.delete(prefix);
        this.degraded = true;
        this.host.fallback();
      });
      this.watchers.set(prefix, watcher);
    } catch {
      this.degraded = true;
      this.host.fallback();
    } finally {
      held.close();
    }
  };
  async prepare() {
    const { drive, db, active } = this.host;
    openBoundedDirectorySync(this.root, true).close();
    const owner = await readMark(this.root);
    if (owner && owner.id !== drive) throw new DriveError("Another Drive owns this folder.");
    if (!owner && active()) {
      if (this.host.requireEmpty) {
        const dir = openBoundedDirectorySync(this.root);
        try {
          if (readdirSync(dir.path).some((name) => name !== ".DS_Store"))
            throw new DriveError("This folder has unowned files.");
        } finally {
          dir.close();
        }
      }
      db.lost(this.place);
      this.host.finder?.load(this.root, []);
      this.missing.clear();
      await publish(this.root, mark, Buffer.from(drive), undefined, active);
    }
    this.watch("");
  }
  /** One `stat`. True when the path leads to another folder than the last full scan went through. */
  async look() {
    if (!this.home || !this.host.active()) return false;
    const now = await folderAt(this.root);
    if (now === this.home) {
      this.looks = 0;
      return false;
    }
    // A scan that fails is tried again ever more rarely. On Linux an event tells of a removed folder, so this one is
    // only away for now, and the watches still hear it.
    const n = ++this.looks;
    if (!(n & (n - 1)) && (now || n >= 8 || process.platform === "darwin")) this.rebuild();
    return !!now;
  }
  // The folder that took the place of ours can lack what was written into the first one, or show it as it was before.
  // So nobody deleted what is missing there: forget that we put it there, and it comes back.
  private settle(files: Map<string, unknown>) {
    const { db } = this.host;
    this.missing.clear();
    this.replaced = new Set(files.keys());
    db.transaction(() => {
      for (const { k, size } of db.sizes(this.place)) {
        if (files.has(k)) continue;
        db.forget(this.place, k);
        // Nobody would fetch a large file again that somebody works with.
        if (size > automatic) this.replaced.add(k);
      }
      for (const { k, path } of db.detach(this.place)) {
        this.replaced.add(k);
        if (!files.has(k)) this.touch(k, path);
      }
    });
  }
  // What still waits to be sent was in the first folder. It belongs into the new one too.
  private async carry(key: string, path: string, stat: Stats | undefined, save: Pending) {
    const { db, active } = this.host;
    const allowed = () => active() && db.latest(this.place, key)?.uuid === save.uuid;
    if (allowed() && (stat || save.hash))
      await publish(this.root, path, save.hash ? db.bytes(save) : null, stat, allowed);
    if (allowed()) {
      db.attach(save.uuid);
      this.replaced.delete(key);
      this.watchParents(path);
    } else this.touch(key);
  }
  /** False when the top folder was replaced meanwhile: what was read mixes two folders. */
  private async scanDir(prefix: string) {
    const { db } = this.host;
    const found = await inspect(join(this.root, prefix), false, 100000, (p) => this.watch(prefix + p));
    if (!prefix && this.held) {
      const now = await folderAt(this.root);
      if (now && now !== this.held) return false;
      if (this.held !== this.home) this.settle(found.files);
      this.home = this.held;
      this.looks = 0;
    }
    const blocked = new Set<string>();
    for (const [path, error] of found.refused) {
      this.refused.set(prefix + path, error);
      blocked.add(pathKey(prefix + path));
    }
    for (const { path } of found.files.values()) this.touch(pathKey(prefix + path), prefix + path, true);
    const all = db.keys(this.place, pathKey(prefix));
    const reset = !prefix && !found.files.size && db.copies(this.place) >= 2;
    for (const k of all) {
      if (reset) {
        db.forget(this.place, k);
        this.host.finder?.record(this.root, k, 0);
      }
      if (blocked.size && [...blocked].some((p) => k === p || k.startsWith(p + "/"))) continue;
      this.touch(k, undefined, true);
    }
    if (!prefix && this.host.finder) {
      // A comparison streams oldest first. Choose only after the complete
      // list is known, without dropping notifications for local changes.
      const latest = db.newestKeys().filter((key) => this.paths.has(key));
      this.paths = new Set([...latest, ...this.paths]);
      for (const key of latest) if (!this.hints.has(key)) this.urgent.delete(key);
    }
    return true;
  }
  async cancelMissing() {
    const { db, drive } = this.host;
    for (const s of db.batch()) {
      if (s.place !== this.place || s.base || this.hints.has(s.k)) continue;
      try {
        if (!(await localStat(this.root, s.path)) && (await readMark(this.root))?.id === drive && !(await this.look()))
          db.cancelNew(this.place, s.k);
      } catch (e) {
        this.refused.set(s.path, reason(e));
      }
    }
  }
  async scan() {
    // After three replacements in a row, the next look goes on.
    for (let round = 0; round < 3; round++) {
      this.reset = false;
      this.degraded = false;
      this.stop();
      this.spelling.clear();
      await this.prepare();
      if (await this.scanDir("")) return;
    }
  }
  get unsettled() {
    return this.busy || this.timers.size > 0;
  }
  get busy() {
    return this.reset || this.dirs.size > 0 || this.paths.size > 0;
  }
  async step(preferred = false) {
    if (this.reset) {
      await this.scan();
      return;
    }
    const sub = this.dirs.values().next().value;
    if (sub) {
      this.dirs.delete(sub);
      const prefix = sub + "/";
      for (const [p, w] of this.watchers)
        if (p.startsWith(prefix)) {
          w.close();
          this.watchers.delete(p);
        }
      try {
        await this.scanDir(prefix);
      } catch (e) {
        if (absent(e)) {
          for (const k of this.host.db.keys(this.place, pathKey(prefix))) this.touch(k);
        } else this.refused.set(sub, reason(e));
      }
      return;
    }
    // The first copy into a starting workspace can spend most of its
    // time waiting for disk sync. Overlap a few independent creates.
    // Edits, renames, deletions and Finder budget decisions stay ordered.
    if (preferred && !this.host.finder && !this.urgent.size && this.paths.size > 1) {
      const group: string[] = [];
      const { db } = this.host;
      for (const key of this.paths) {
        if (this.hints.has(key) || db.copy(this.place, key) || db.latest(this.place, key) || !db.head(key)) break;
        group.push(key);
        if (group.length === 8) break;
      }
      if (group.length > 1) {
        const results = await Promise.allSettled(group.map((key) => this.apply(key, undefined, "initial")));
        for (const r of results) if (r.status === "rejected") throw r.reason;
        return;
      }
    }
    const key = this.urgent.values().next().value ?? this.paths.values().next().value;
    if (key !== undefined) await this.apply(key);
  }
  private align(from: string, to: string) {
    if (from === to || pathKey(from) !== pathKey(to)) return;
    const parts = from.split("/"),
      dest = to.split("/");
    let prefix = "";
    for (const [i, name] of parts.entries()) {
      if (name !== dest[i]) {
        const held = openBoundedDirectorySync(join(this.root, prefix));
        try {
          const old = join(held.path, name),
            target = join(held.path, dest[i]);
          const a = lstatSync(old, { throwIfNoEntry: false });
          if (a) {
            const b = lstatSync(target, { throwIfNoEntry: false });
            if (a.isSymbolicLink() || (b && (a.ino !== b.ino || a.dev !== b.dev)))
              throw new DriveError("Another file uses this name.");
            renameSync(old, target);
          }
        } finally {
          held.close();
        }
      }
      prefix += dest[i] + "/";
    }
  }
  // A large copy is opt-in. Carry that choice to the new path, even
  // after a fresh comparison that skipped intermediate names. Install
  // before retiring the old path so a crash always leaves a whole copy.
  private async moveLarge(file: string, hash: string, data: Buffer, allowed: () => boolean) {
    const { db } = this.host,
      place = this.place;
    const key = db.location(file);
    if (!key) return true;
    const target = db.head(key);
    if (!target || target.sha256 !== hash) return true;
    const current = () =>
      allowed() && this.host.current(key) && db.head(key)?.id === target.id && !db.latest(place, key);
    if (!current()) return false;
    if (await localStat(this.root, target.path)) {
      this.touch(key);
      return db.copy(place, key)?.id === target.id && current();
    }
    const installed = await publish(this.root, target.path, data, undefined, current, (staged) => {
      if (current()) db.stage(place, key, staged, target);
    });
    if (!installed) return false;
    this.host.finder?.record(this.root, key, data.length);
    db.remember(place, key, target.path, target.id, file, hash, data.length, null);
    db.confirmed(place, key, target, installed);
    this.watchParents(target.path);
    return current();
  }
  private watchParents(path: string) {
    let prefix = "";
    for (const name of path.split("/").slice(0, -1)) {
      prefix += name + "/";
      this.watch(prefix);
    }
  }
  async apply(key: string, downloaded?: { id: string; data: Buffer }, mode?: "fetch" | "initial") {
    const explicit = mode === "fetch";
    const { db, active, drive, finder } = this.host,
      place = this.place;
    const head = db.head(key),
      pending = db.latest(place, key);
    let copy = db.copy(place, key);
    const hint = this.hints.get(key);
    this.urgent.delete(key);
    this.paths.delete(key);
    this.hints.delete(key);
    let path = hint ?? copy?.path ?? head?.path;
    if (!path || !active()) return;
    try {
      checkPath(path);
      const allowed = () =>
        active() && this.host.current(key) && db.head(key)?.id === head?.id && !db.latest(place, key);
      if ((await readMark(this.root))?.id !== drive) {
        this.rebuild();
        return;
      }
      checkFolders(this.root, path);
      if (head) {
        const parent = dirname(head.path) + "/",
          old = this.spelling.get(pathKey(parent));
        if (old && old !== parent) this.align(old.slice(0, -1), parent.slice(0, -1));
        this.align(path, head.path);
        path = head.path;
      }
      const stat = await localStat(this.root, path);
      // Another folder says nothing about what somebody did until a full scan has compared it.
      if (await this.look()) return;
      if (mode === "initial" && stat) {
        this.touch(key, path);
        return;
      }
      if (!stat && !copy && pending && (await readMark(this.root))?.id === drive && active()) db.cancelNew(place, key);
      if (
        stat &&
        copy &&
        copy.id === head?.id &&
        copy.path === path &&
        !pending &&
        db.stable(place, key, head.id, stat)
      ) {
        this.missing.delete(key);
        this.replaced.delete(key);
        return;
      }
      if (stat) finder?.record(this.root, key, stat.size);
      if (stat && stat.size > inline && !explicit && !downloaded) {
        const now = performance.now(),
          previous = this.settling.get(key);
        const since = previous && same(previous.stat, stat) ? previous.since : now;
        const first = previous?.first ?? now;
        const left = Math.min(first + 30000, since + 1000) - now;
        if (left > 0) {
          this.hints.set(key, path);
          this.settling.set(key, { stat, since, first });
          this.later(key, left + 5);
          return;
        }
      }
      this.settling.delete(key);
      // A truncating write produces a real zero-length file before its
      // first write. Confirm an empty edit separately, like a removal.
      if (stat?.size === 0 && copy?.size !== 0) {
        const since = this.empty.get(key) ?? performance.now();
        const left = since + 125 - performance.now();
        if (left > 0) {
          this.hints.set(key, path);
          this.empty.set(key, since);
          this.later(key, left + 5);
          return;
        }
      }
      this.empty.delete(key);
      const protectedFile = key === "agents.md" && this.host.shared;
      if (stat) {
        this.missing.delete(key);
        const data = await readSource(this.root, path);
        const hash = await digest(data, !protectedFile);
        const after = await localStat(this.root, path);
        if (!active() || !after || !same(stat, after)) {
          this.touch(key);
          return;
        }
        if (this.replaced.has(key)) {
          // The new folder shows an older version, or an edit of one: neither may undo what came after it.
          if (hash !== copy?.hash && hash !== pending?.hash) copy = db.earlier(place, key, path, hash) ?? copy;
          if (pending && hash === copy?.hash) return await this.carry(key, path, stat, pending);
          if (pending) db.attach(pending.uuid, hash !== pending.hash);
          this.replaced.delete(key);
        }
        if (!pending && copy?.hash !== hash) copy = db.recover(place, key, path, stat, hash, data) ?? copy;
        if (
          !pending &&
          copy &&
          copy.size > automatic &&
          copy.hash === hash &&
          copy.file !== head?.file_id &&
          allowed()
        ) {
          if (!(await this.moveLarge(copy.file, hash, data, allowed))) {
            this.later(key, 1500);
            return;
          }
        }
        if (!pending && allowed() && head?.sha256 === hash) {
          if (copy?.id !== head.id || copy.path !== path)
            db.remember(
              place,
              key,
              path,
              head.id,
              head.file_id,
              hash,
              data.length,
              data.length <= inline ? data : null,
            );
          db.confirmed(place, key, head, stat);
          if (this.refused.get(path) !== "rights") this.refused.delete(path);
          return;
        }
        if (hash !== (pending ? pending.hash : copy?.hash)) {
          if (protectedFile) this.refused.set(path, "rights");
          else {
            this.refused.delete(path);
            checkFolders(this.root, path);
            db.enqueue(place, path, pending ? db.copy(place, key) : copy, data, hash);
            this.host.send(place, key);
            return;
          }
        }
      }
      if (!stat && pending && this.replaced.has(key)) return await this.carry(key, path, stat, pending);
      if (pending || !allowed()) return;
      // Only a verified previous publication is evidence of removal. A
      // missing on-demand file is an eviction, even after a restart.
      if (!stat && copy) {
        if (protectedFile) this.refused.set(path, "rights");
        else if (copy.size <= automatic && head?.id === copy.id) {
          const first = this.missing.get(key) ?? performance.now();
          if (!this.missing.has(key)) this.disappeared = first;
          const left = Math.min(first + 30000, this.disappeared + 5000) - performance.now();
          if (left > 0) {
            this.missing.set(key, first);
            this.later(key, left + 10);
            return;
          }
          if ((await readMark(this.root))?.id !== drive) {
            this.rebuild();
            return;
          }
          if (!allowed() || (await localStat(this.root, path))) return;
          db.enqueue(place, path, copy, null, null);
          this.missing.delete(key);
          this.host.send(place, key);
          return;
        }
        if (finder && copy.size > automatic && head?.id === copy.id) db.evict(place, key, copy.id);
        db.forget(place, key);
        finder?.record(this.root, key, 0);
      }
      const wanted = explicit || (stat && copy && copy.size > automatic) || this.replaced.has(key);
      if (!head || (!finder && head.bytes > automatic && !wanted)) {
        this.replaced.delete(key);
        if (stat) await publish(this.root, path, null, stat, allowed);
        if (!allowed()) return;
        db.forget(place, key);
        finder?.record(this.root, key, 0);
        // Only a removed working copy names parents we can retire. An
        // evicted file still exists in the Drive and may be fetched again.
        if (!head && stat && copy) {
          for (let dir = dirname(path); dir !== "." && allowed(); dir = dirname(dir))
            await removeVacant(this.root, dir);
        }
        return;
      }
      if (finder && !explicit && (db.evicted(place, key, head.id) || !finder.reserve(this.root, key, head.bytes)))
        return;
      const data = downloaded?.id === head.id ? downloaded.data : (payload(head) ?? db.cached(key, head.id));
      if (!data) {
        this.host.download(head);
        return;
      }
      const installed = await publish(this.root, path, data, stat, allowed, (staged) => {
        if (allowed()) db.stage(place, key, staged, head);
      });
      if (!installed) return;
      finder?.record(this.root, key, data.length);
      db.remember(
        place,
        key,
        path,
        head.id,
        head.file_id,
        head.sha256,
        data.length,
        data.length <= inline ? data : null,
      );
      db.confirmed(place, key, head, installed);
      this.replaced.delete(key);
      this.watchParents(path);
    } catch (e) {
      this.refused.set(path, reason(e));
      if (explicit) throw e;
      if (absent(e) || !(e instanceof DriveError)) this.later(key, 500);
    }
  }
}
