import { encodeReceipt, findReceipt, keyBytes, pack, records, split, timestamp } from "./receipts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  renameTarget,
  replay,
  prepare,
  localLimits,
  combine,
  complete,
  type Operation,
  type DriveView,
  type Receipt,
  type Answer,
} from "@zeros/protocol/drive/rules";
import { checkContent, pathKey, Refusal, maxBytes } from "@zeros/protocol/drive/names";
import { retainFile, retainVersion, receiptCutoff, overBudget } from "@zeros/protocol/drive/retention";
import type { Entry, Version } from "@zeros/protocol/drive/decide";

import { inline, Objects, type Packed, type Slice } from "./objects";
import type { Quota } from "./quota";
export const limits = {
  bytes: maxBytes,
  textBytes: localLimits.textBytes,
  inline,
  files: 100000,
};
export const hash = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
type SqlValue = string | number | null | ArrayBuffer;
type Row = Record<string, SqlValue>;
interface Saved {
  key: string;
  receipt: Receipt;
  at: number;
}
type Snapshot = { meta: string; seq: number; fragment: number; data: ArrayBuffer | string };
type FileRow = { meta: string; path: string; deleted_at: number | null };
function head(row: FileRow | undefined): Entry | undefined {
  if (row) return { ...JSON.parse(row.meta), path: row.path, deleted_at: row.deleted_at };
}
const heads =
  "SELECT v.meta,f.path,f.deleted_at FROM files f JOIN versions v ON v.file=f.file AND v.seq=coalesce(f.version_seq,f.seq) ";
const listing =
  "SELECT f.seq,v.meta,f.path,f.deleted_at,typeof(v.data)='text' packed FROM files f CROSS JOIN versions v ON v.file=f.file AND v.seq=coalesce(f.version_seq,f.seq) ";
function listed(row: FileRow & { packed: number; seq: number }): Entry & { packed?: true } {
  const file = head(row)!;
  file.change = row.seq;
  return row.packed ? { ...file, packed: true } : file;
}
const day = 86400000;

export const content = (data: Uint8Array) => ({ sha256: hash(data), bytes: data.length });
export type Start = { version: Version; data: Uint8Array };

export interface Sweep {
  file: string;
  seq: number;
  number?: number;
  newer?: number;
  drop?: boolean;
  expiring?: number;
  hours: Record<number, number>;
  total: number;
  border?: number;
  retained?: number;
}

export class MoveLimit {
  constructor(readonly retryMs: number) {}
}

export class Storage implements DriveView {
  writes = 0;
  reads = 0;
  counter: number;
  forgotten: number;
  sign: string;
  private live: number;
  private pending = new Map<string, Saved>();
  private supplied?: Start;
  private cached?: { id: string; bytes: Uint8Array };
  constructor(private sql: SqlStorage) {
    for (const q of [
      "CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY,k TEXT,path TEXT NOT NULL,seq INTEGER NOT NULL,deleted_at INTEGER,bulk INTEGER DEFAULT 0,version_seq INTEGER,group_id TEXT) WITHOUT ROWID",
      "CREATE UNIQUE INDEX IF NOT EXISTS live ON files(k) WHERE k IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS changed ON files(seq)",
      "CREATE TABLE IF NOT EXISTS versions(file TEXT,seq INTEGER,number INTEGER,meta TEXT,data BLOB,fragment INTEGER,anchor BLOB,PRIMARY KEY(file,seq)) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS move_window(id INTEGER PRIMARY KEY,until INTEGER,moved INTEGER)",
      "CREATE TABLE IF NOT EXISTS renames(file TEXT,k TEXT,seq INTEGER,at INTEGER,PRIMARY KEY(file,k)) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS receipts(lower TEXT PRIMARY KEY,items BLOB NOT NULL) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY,sign TEXT,forgotten INTEGER)",
    ])
      sql.exec(q);
    // A move advances the list cursor without changing the version id.
    if (
      !sql
        .exec("PRAGMA table_info(renames)")
        .toArray()
        .some((c) => c.name === "at")
    )
      sql.exec("ALTER TABLE renames ADD COLUMN at INTEGER DEFAULT " + Date.now());
    const columns = sql.exec("PRAGMA table_info(files)").toArray();
    if (!columns.some((c) => c.name === "version_seq")) sql.exec("ALTER TABLE files ADD COLUMN version_seq INTEGER");
    if (!columns.some((c) => c.name === "group_id")) {
      sql.exec("ALTER TABLE files ADD COLUMN group_id TEXT");
      sql.exec(
        "UPDATE files SET group_id=(SELECT json_extract(meta,'$.save_id') FROM versions WHERE versions.file=files.file AND versions.seq=files.seq) WHERE deleted_at IS NOT NULL",
      );
    }
    sql.exec("CREATE INDEX IF NOT EXISTS deleted_group ON files(group_id,seq) WHERE group_id IS NOT NULL");
    this.run("INSERT OR IGNORE INTO state VALUES(1,?,0)", crypto.randomUUID());
    const state = this.run<{ sign: string; forgotten: number }>("SELECT * FROM state")[0];
    this.sign = state.sign;
    this.forgotten = state.forgotten;
    this.counter = Math.max(this.forgotten, Number(this.run("SELECT max(seq) n FROM files")[0].n));
    this.live = Number(this.run("SELECT count(*) n FROM files WHERE k IS NOT NULL")[0].n);
  }
  private run<T extends Row = Row>(query: string, ...args: SqlValue[]) {
    const cursor = this.sql.exec<T>(query, ...args);
    const rows = cursor.toArray();
    this.reads += cursor.rowsRead;
    this.writes += cursor.rowsWritten;
    return rows;
  }
  rotate() {
    this.sign = crypto.randomUUID();
    this.run("UPDATE state SET sign=?", this.sign);
  }
  liveBytes() {
    return Number(
      this.run(
        "SELECT coalesce(sum(json_extract(v.meta,'$.bytes')),0) total FROM files f CROSS JOIN versions v ON v.file=f.file AND v.seq=coalesce(f.version_seq,f.seq) WHERE f.k IS NOT NULL",
      )[0].total,
    );
  }
  count() {
    return this.live;
  }
  taken(key: string, folders: boolean) {
    return (
      !!this.run("SELECT 1 FROM files WHERE k=? LIMIT 1", key).length ||
      (folders && !!this.run("SELECT 1 FROM files WHERE k>=? AND k<? LIMIT 1", key + "/", key + "0").length)
    );
  }
  fileAt(key: string) {
    return head(this.run<FileRow>(heads + "WHERE f.k=?", key)[0]);
  }
  head(file: string) {
    return head(this.run<FileRow>(heads + "WHERE f.file=?", file)[0]);
  }
  renamed(file: string, key: string, since: number) {
    return !!this.run("SELECT 1 FROM renames WHERE file=? AND k=? AND seq>?", file, key, since).length;
  }
  rename(drive: string, saveId: string, path: string, name: string, file: string | null, now: number) {
    const request = JSON.stringify(["rename", path, name, file]);
    const done = replay(this, { drive, saveId }, request);
    if (done) return done;
    const from = pathKey(path);
    type Member = { id: string; path: string; k: string };
    const page = (after: string) =>
      file === null
        ? this.run<Member>("SELECT file id,path,k FROM files WHERE k>? AND k<? ORDER BY k LIMIT 128", after, from + "0")
        : this.run<Member>("SELECT file id,path,k FROM files WHERE file=? AND k=?", file, from);
    const members = page(from + "/");
    if (!members.length) throw new Refusal("gone", "The file or folder has moved.");
    const target = renameTarget(this, path, name, file === null, members.length);
    // Validate the entire subtree before publication. Seek the same pages
    // again inside this transaction so memory stays bounded at 100k names.
    function* moves(counter: number) {
      let rows = members;
      for (;;) {
        for (const row of rows) yield target.move(row, ++counter);
        if (rows.length < 128) return;
        rows = page(rows[rows.length - 1].k);
      }
    }
    // One durable allowance for all sockets. Replays cost nothing. Stop
    // validation as soon as the remaining allowance cannot cover the move.
    const window = this.run<{ until: number; moved: number }>(
      "SELECT until,moved FROM move_window WHERE id=1 AND until>?",
      now,
    )[0] ?? { until: now + 3600000, moved: 0 };
    const limit = Math.max(2000, 3 * this.live);
    for (const move of moves(this.counter)) {
      if (move.change > this.counter + limits.files) throw new Refusal("full", "Too many files.");
      if (++window.moved > limit) throw new MoveLimit(window.until - now);
    }
    this.run("INSERT OR REPLACE INTO move_window VALUES(1,?,?)", window.until, window.moved);
    for (const move of moves(this.counter)) {
      if (move.key !== move.oldKey)
        this.run("INSERT OR REPLACE INTO renames VALUES(?,?,?,?)", move.file, move.oldKey, move.change, now);
      this.run(
        "UPDATE files SET k=?,path=?,version_seq=coalesce(version_seq,seq),seq=? WHERE file=?",
        move.key,
        move.path,
        move.change,
        move.file,
      );
      this.counter = move.change;
    }
    this.listRevision++;
    const first = members[0].id;
    const receipt: Receipt = { drive_id: drive, request, result: "same", file_id: first, saved_id: null };
    this.pending.set(saveId, { key: saveId, receipt, at: now });
    return { result: receipt.result, newest: this.head(first), saved: null };
  }
  version(id: string, localOnly = false): Version | undefined {
    if (this.supplied?.version.id === id) return this.supplied.version;
    const [file, seq] = id.split(":");
    if (!Number.isSafeInteger(Number(seq))) return;
    const row = this.run(
      "SELECT meta FROM versions WHERE file=? AND seq=?" + (localOnly ? " AND typeof(data)='blob'" : ""),
      file,
      Number(seq),
    )[0];
    if (row) {
      const v = JSON.parse(String(row.meta)) as Version;
      if (v.id === id) return v;
    }
  }
  private page(key: string) {
    return this.run<{ lower: string; items: ArrayBuffer }>(
      "SELECT lower,items FROM receipts WHERE lower<=? ORDER BY lower DESC LIMIT 1",
      key.replaceAll("-", ""),
    )[0];
  }
  save(key: string, request = "", drive = "") {
    if (!/^[0-9a-f]{32}$/.test(key.replaceAll("-", ""))) return;
    const pending = this.pending.get(key);
    if (pending) return pending.receipt;
    const page = this.page(key);
    if (!page) return;
    return findReceipt(new Uint8Array(page.items), keyBytes(key), request, drive, (file, seq) => {
      const row = this.run<{ id: string }>(
        "SELECT json_extract(meta,'$.id') id FROM versions WHERE file=? AND seq=?",
        file,
        seq,
      )[0];
      return row?.id ?? null;
    });
  }
  flush() {
    const groups = new Map<string, Uint8Array[]>();
    for (const item of this.pending.values()) {
      const page = this.page(item.key);
      const lower = page?.lower ?? "";
      const group = groups.get(lower) ?? (page ? [new Uint8Array(page.items)] : []);
      group.push(encodeReceipt(item.key, item.receipt, item.at));
      groups.set(lower, group);
    }
    for (const [lower, items] of groups)
      split(lower, items, (key, data) => this.run("INSERT OR REPLACE INTO receipts VALUES(?,?)", key, data));
    this.pending.clear();
  }
  prior(file: string, base: string | null, sha: string) {
    const after = base?.startsWith(file + ":") ? Number(base.split(":")[1]) : 0;
    const row = this.run(
      "SELECT meta FROM versions WHERE file=? AND seq>? AND json_extract(meta,'$.parent_id') IS ? AND json_extract(meta,'$.sha256')=? AND json_extract(meta,'$.kind')='saved' LIMIT 1",
      file,
      Number.isSafeInteger(after) ? after : 0,
      base,
      sha,
    )[0];
    return row ? (JSON.parse(String(row.meta)) as Version) : undefined;
  }
  group(v: Entry) {
    const first = this.run(
      "SELECT meta,CASE WHEN typeof(data)='text' THEN json_extract(data,'$.fragment') ELSE length(data) END n FROM versions WHERE file=? AND seq>coalesce((SELECT seq FROM versions WHERE file=? AND number<>? ORDER BY seq DESC LIMIT 1),0) ORDER BY seq LIMIT 1",
      v.file_id,
      v.file_id,
      v.number,
    )[0];
    const original = JSON.parse(String(first.meta)) as Version;
    return { started: original.created_at, baseBytes: original.bytes - Number(first.n), baseHash: null };
  }
  read(id: string, objects?: Objects) {
    if (this.supplied?.version.id === id) return this.supplied.data;
    const v = this.version(id);
    if (!v) throw new Refusal("gone", "Missing version.");
    if (this.cached?.id === id) return this.cached.bytes;
    const bytes = new Uint8Array(v.bytes);
    let remaining = v.bytes;
    const rows = this.sql.exec<Snapshot>(
      "SELECT coalesce(anchor,data) data,fragment FROM versions WHERE file=? AND seq<=? ORDER BY seq DESC",
      v.file_id,
      v.change,
    );
    for (const row of rows) {
      if (typeof row.data === "string") return (objects ?? new Objects()).read(v, JSON.parse(row.data) as Packed);
      remaining -= row.data.byteLength;
      bytes.set(new Uint8Array(row.data), remaining);
      if (!row.fragment) break;
    }
    this.reads += rows.rowsRead;
    if (remaining !== 0 || hash(bytes) !== v.sha256) throw Error("content");
    return bytes;
  }
  // Copies of a retained version can share its verified range without I/O.
  private copy(v: Version) {
    if (this.supplied?.version.id === v.id) return this.supplied.data;
    const pointer = this.run(
      "SELECT data FROM versions WHERE file=? AND seq=? AND typeof(data)='text'",
      v.file_id,
      v.change,
    )[0];
    return pointer ? String(pointer.data) : this.read(v.id);
  }
  private detach(file: string, seq: number) {
    const child = this.run(
      "SELECT seq,fragment,meta FROM versions WHERE file=? AND seq>? ORDER BY seq LIMIT 1",
      file,
      seq,
    )[0];
    if (child?.fragment) {
      const first = JSON.parse(String(child.meta)) as Version;
      this.run(
        "UPDATE versions SET anchor=?,fragment=0 WHERE file=? AND seq=?",
        this.read(first.id).buffer as ArrayBuffer,
        file,
        first.change,
      );
    }
  }
  listRevision = 0;
  locate(id: string): Slice | undefined {
    const [file, seq] = id.split(":");
    if (!Number.isSafeInteger(Number(seq))) return;
    const row = this.run<{ data: string; meta: string }>(
      "SELECT data,meta FROM versions WHERE file=? AND seq=? AND typeof(data)='text'",
      file,
      Number(seq),
    )[0];
    if (!row) return;
    const v = JSON.parse(row.meta) as Version;
    if (v.id === id) return { bytes: v.bytes, sha256: v.sha256, ref: JSON.parse(row.data) };
  }
  archive(v: Version, pointer: Packed) {
    if (!this.version(v.id, true)) return;
    this.listRevision++;
    this.detach(v.file_id, v.change);
    this.run(
      "UPDATE versions SET data=?,anchor=NULL,fragment=0 WHERE file=? AND seq=? AND typeof(data)='blob'",
      JSON.stringify(pointer),
      v.file_id,
      v.change,
    );
    if (this.cached?.id === v.id) this.cached = undefined;
  }
  deleted(groupId: string, limit: number) {
    return this.run<FileRow>(heads + "WHERE f.group_id=? ORDER BY f.seq LIMIT ?", groupId, limit).map(
      (row) => head(row)!,
    );
  }
  list(bin = false, after = 0, limit = 256) {
    const files = this.run<FileRow & { packed: number; seq: number }>(
      listing + "WHERE f.deleted_at IS " + (bin ? "NOT NULL" : "NULL") + " AND f.seq>? ORDER BY f.seq LIMIT ?",
      after,
      limit,
    ).map(listed);
    if (!bin) return files;
    const counts = new Map<string, number>();
    return files.map((file) => {
      const groupId = file.groupId ?? file.save_id;
      const groupCount =
        counts.get(groupId) ?? Number(this.run("SELECT count(*) n FROM files WHERE group_id=?", groupId)[0].n);
      counts.set(groupId, groupCount);
      return { ...file, groupId, groupCount };
    });
  }
  changes(after: number, limit = 256) {
    return this.run<FileRow & { packed: number; seq: number }>(
      listing + "WHERE f.seq>? ORDER BY f.seq LIMIT ?",
      after,
      limit,
    ).map(listed);
  }
  history(file: string, before = Number.MAX_SAFE_INTEGER, limit = 256) {
    return this.run(
      "SELECT meta,max(seq) FROM versions WHERE file=? AND number<? GROUP BY number ORDER BY number DESC LIMIT ?",
      file,
      before,
      limit,
    ).map((r) => JSON.parse(String(r.meta)) as Version);
  }
  contributors(id: string, before: number) {
    const v = this.version(id);
    if (v?.kind !== "added") return [];
    // Pieces of one append group are consecutive for this file. An older
    // version id pins the end even while another writer extends the group.
    const pieces = [];
    for (const row of this.run(
      "SELECT meta,CASE WHEN typeof(data)='text' THEN json_extract(data,'$.fragment') ELSE length(data) END n FROM versions WHERE file=? AND seq<? ORDER BY seq DESC LIMIT 256",
      v.file_id,
      Math.min(before, v.change + 1),
    )) {
      const piece = JSON.parse(String(row.meta)) as Version;
      if (piece.number !== v.number) break;
      const { person, who, author, chat_id, workspace_id, created_at, change } = piece;
      pieces.push({ person, who, author, chat_id, workspace_id, created_at, change, bytes: Number(row.n) });
    }
    return pieces;
  }
  apply(
    op: Operation,
    bytes: Uint8Array,
    now: number,
    start?: Start,
    bulk = false,
    quota?: Quota,
    objects?: Objects,
    credit = 0,
  ): Answer {
    this.supplied = start;
    try {
      if (bytes.length > limits.bytes) throw new Refusal("size", "Large file.");
      checkContent(bytes);
      // The adapter verifies inline bytes or receives a checked R2 reference.
      const prepared = prepare(this, op, now, limits);
      if ("answer" in prepared) return prepared.answer;
      const { head: current, merge, read } = prepared;
      if (op.operation === "delete" && op.groupId) {
        if (op.groupFolder && !pathKey(current!.path).startsWith(pathKey(op.groupFolder) + "/"))
          throw new Refusal("gone", "The file has moved.");
        const [member] = this.deleted(op.groupId, 1);
        if (
          member &&
          (member.groupFolder !== op.groupFolder ||
            (!member.person && member.machine_id !== op.writer.machineId) ||
            member.person !== op.writer.person)
        )
          throw new Refusal("reused", "This deletion group belongs to another operation.");
      }
      const load = (v: Version) => (v.bytes > inline ? (objects ??= new Objects()).read(v) : this.read(v.id, objects));
      const before = merge?.current ?? (op.operation === "add" ? read : undefined);
      const previous = before ? load(before) : undefined;
      const incoming =
        merge && op.operation === "save" && op.content.bytes > inline
          ? (objects ??= new Objects()).read(op.content)
          : bytes;
      const combined = combine(prepared, incoming, previous, merge ? load(merge.start) : undefined);
      const output = combined && content(combined.bytes);
      if (combined) checkContent(combined.bytes);
      const plan = complete(this, prepared, {
        now,
        counter: this.counter,
        ids: { file: crypto.randomUUID(), first: crypto.randomUUID(), second: crypto.randomUUID() },
        combined: output,
        fragment: combined?.fragment,
      });
      const { rows, paths, result, saved, receipt } = plan;
      // The decision can leave two heads, or store a merge parent that
      // never becomes a head. Charge just the live changes before any write.
      if (rows.length) {
        let delta = 0,
          create = false,
          text = true;
        for (const v of rows) {
          if (v.replaced_at !== null) continue;
          if (current && v.file_id === current.file_id && current.deleted_at === null) delta -= current.bytes;
          else create = true;
          if (v.kind !== "deleted") delta += v.bytes;
          if (v.bytes > 1_000_000) text = false;
        }
        const conflictEdit =
          op.operation === "save" &&
          prepared.start &&
          prepared.start.kind !== "deleted" &&
          current?.deleted_at === null;
        quota?.check(delta, create && !conflictEdit, text, credit);
        if (output && output.bytes > inline) (objects ??= new Objects()).ensure(output, combined!.bytes);
        quota?.charge(delta);
      }
      // Include the lookup key in each opaque version id. No secondary index
      // on versions is needed, even for an immutable prefix of an append.
      const ids = new Map(rows.map((v) => [v.id, v.file_id + ":" + v.change + ":" + v.sha256]));
      for (const v of rows) {
        v.id = ids.get(v.id)!;
        if (v.second_parent_id) v.second_parent_id = ids.get(v.second_parent_id) ?? v.second_parent_id;
        if (op.operation === "delete") {
          v.groupId = op.groupId ?? op.saveId;
          v.groupFolder = op.groupFolder;
        }
        const payload =
          v.kind === "added"
            ? plan.addition!.fragment
            : v.bytes > inline
              ? null
              : v.kind === "merged"
                ? combined!.bytes
                : v.kind === "restored" || v.kind === "deleted" || (v.kind === "beside" && v.parent_id === current?.id)
                  ? this.copy(read ?? current!)
                  : bytes;
        // Bound reconstruction even when a retained minute has thousands
        // of tiny fragments. Keep the original fragment for the audit.
        // A packed parent also forces an anchor, keeping local chains local.
        const depth =
          v.kind === "added" && v.bytes <= inline
            ? 1 +
              Number(
                this.run(
                  "SELECT CASE WHEN typeof(data)='text' THEN 31 ELSE fragment END fragment FROM versions WHERE file=? ORDER BY seq DESC LIMIT 1",
                  v.file_id,
                )[0]?.fragment ?? 0,
              )
            : 0;
        this.run(
          "INSERT INTO versions VALUES(?,?,?,?,?,?,?)",
          v.file_id,
          v.change,
          v.number,
          JSON.stringify(v),
          typeof payload === "string" ? payload : payload ? (payload.slice().buffer as ArrayBuffer) : null,
          depth % 32,
          depth === 32 ? (combined!.bytes.slice().buffer as ArrayBuffer) : null,
        );
        if (v.replaced_at !== null) continue;
        const path = paths.get(v.file_id) ?? current!.path;
        if (v.kind === "deleted") {
          this.run(
            "UPDATE files SET k=NULL,version_seq=NULL,seq=?,deleted_at=?,bulk=?,group_id=? WHERE file=?",
            v.change,
            now,
            Number(bulk),
            v.groupId!,
            v.file_id,
          );
          this.live--;
        } else if (paths.has(v.file_id)) {
          this.run(
            "INSERT INTO files(file,k,path,seq,deleted_at,bulk) VALUES(?,?,?,?,NULL,0) ON CONFLICT(file) DO UPDATE SET k=excluded.k,path=excluded.path,seq=excluded.seq,version_seq=NULL,group_id=NULL,deleted_at=NULL,bulk=0",
            v.file_id,
            pathKey(path),
            path,
            v.change,
          );
          this.live++;
        } else this.run("UPDATE files SET version_seq=NULL,seq=? WHERE file=?", v.change, v.file_id);
      }
      if (plan.addition && saved) this.cached = { id: saved.id, bytes: combined!.bytes };
      this.counter += rows.length;
      receipt.saved_id = saved?.id ?? null;
      this.pending.set(op.saveId, { key: op.saveId, receipt, at: now });
      return {
        result,
        newest: this.head(receipt.file_id) ?? null,
        saved,
        ...(plan.replaced && { replaced: plan.replaced }),
        ...(plan.besideId && { beside: this.head(plan.besideId) }),
      };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return {
        result: "refused",
        code: error.code,
        saved: null,
        newest: "path" in op ? (this.fileAt(pathKey(op.path)) ?? null) : null,
      };
    } finally {
      this.supplied = undefined;
    }
  }
  // Descend the existing primary key, including through a single very long
  // file. Carry the newer group's date and the decision for an unfinished
  // append group across alarms. No OFFSET, aggregate or per-file sort.
  collect(now: number, cursor?: Sweep, pins = new Set<string>(), limit = 5_000_000_000) {
    const s: Sweep = cursor ?? { file: "~", seq: 0, hours: {}, total: 0 };
    const rows = this.run<{
      file: string;
      seq: number;
      meta: string;
      deleted_at: number | null;
      bulk: number;
      latest: number;
    }>(
      `
      SELECT v.file,v.seq,v.meta,f.deleted_at,f.bulk,coalesce(f.version_seq,f.seq) latest FROM versions v
      CROSS JOIN files f ON f.file=v.file WHERE (v.file,v.seq)<(?,?)
      ORDER BY v.file DESC,v.seq DESC LIMIT 80`,
      s.file,
      s.seq,
    );
    let next = Infinity;
    const finish = () => {
      if (s.expiring === undefined) return;
      // Keep the tombstone and its head together until the final slice.
      const seq = s.expiring;
      delete s.expiring;
      if (!this.run("SELECT 1 FROM files WHERE file=? AND seq=?", s.file, seq).length) return;
      this.run("DELETE FROM versions WHERE file=? AND seq=?", s.file, seq);
      this.run("DELETE FROM renames WHERE file=?", s.file);
      this.run("DELETE FROM files WHERE file=?", s.file);
      this.listRevision++;
      this.forgotten = Math.max(this.forgotten, seq);
      this.run("UPDATE state SET forgotten=?", this.forgotten);
    };
    for (const row of rows) {
      if (row.file !== s.file) {
        finish();
        s.file = row.file;
        s.number = undefined;
        s.newer = undefined;
        s.drop = false;
      }
      s.seq = row.seq;
      const rule = retainFile(row, now);
      if (row.deleted_at !== null && rule !== "expire") next = Math.min(next, row.deleted_at + 30 * day);
      if (rule === "protect") continue;
      if (rule === "expire" && row.seq === row.latest) {
        s.expiring = row.seq;
        continue;
      }
      const v = JSON.parse(row.meta) as Version;
      if (s.number !== v.number) {
        const replacement = v.replaced_at ?? s.newer ?? null;
        const pinned =
          pins.has(v.id) ||
          (v.kind === "added" &&
            Array.from(pins).some((id) => id.startsWith(s.file + ":") && this.version(id)?.number === v.number));
        const verdict = retainVersion({ ...v, replaced_at: replacement, pinned }, now);
        let remove = rule === "expire" || verdict === "remove";
        if (!remove && verdict === "budget" && replacement !== null) {
          const hour = Math.floor(replacement / 3600000);
          if (s.border === undefined) {
            s.hours[hour] = (s.hours[hour] ?? 0) + v.bytes;
            s.total += v.bytes;
          } else if (hour < s.border || (hour === s.border && s.total > 0)) {
            remove = true;
            if (s.retained !== undefined) s.retained -= v.bytes;
            if (hour === s.border) s.total -= v.bytes;
          }
          if (!remove)
            next = Math.min(
              next,
              replacement + (Math.floor(replacement / day) > Math.floor(v.created_at / day) ? 30 * day : day + 1),
            );
        }
        if (remove && !s.drop && rule !== "expire") {
          // Detach the nearest surviving prefix before deleting its base.
          this.detach(s.file, s.seq);
        }
        s.drop = remove;
        s.number = v.number;
        s.newer = v.created_at;
      }
      if (s.drop) this.run("DELETE FROM versions WHERE file=? AND seq=?", s.file, s.seq);
    }
    if (rows.length === 80) return { cursor: s, next };
    finish();
    return { cursor: this.trimPlan(s, limit), next, measured: s };
  }
  trimPlan(s: Sweep, limit: number) {
    // Only one second pass if necessary. The hourly histogram is bounded
    // by the thirty-day retention window, independent of version count.
    if (s.border === undefined && overBudget(s.total, limit)) {
      let excess = s.total - limit;
      for (const hour of Object.keys(s.hours)
        .map(Number)
        .sort((a, b) => a - b)) {
        if (excess <= s.hours[hour]) {
          const trim: Sweep = { file: "~", seq: 0, hours: {}, total: excess, border: hour, retained: s.total };
          return trim;
        }
        excess -= s.hours[hour];
      }
    }
    return undefined;
  }
  // A retained version (including a never-edited head) can still be
  // offered under any intermediate name it had. Once those bases are
  // gone, allow a disconnected writer the same 30 days as save receipts
  // to supply its original bytes. Scan by primary key in bounded pages.
  collectRenames(now: number, after: [string, string] = ["", ""]) {
    const page = this.run<{ file: string; k: string; at: number; needed: number }>(
      `
      SELECT r.file,r.k,r.at,EXISTS(
        SELECT 1 FROM versions v WHERE v.file=r.file AND v.seq<r.seq
      ) AS needed FROM renames r WHERE (r.file,r.k)>(?,?) ORDER BY r.file,r.k LIMIT 128`,
      ...after,
    );
    let next = Infinity;
    for (const r of page) {
      if (r.needed) continue;
      if (r.at <= receiptCutoff(now, 30)) this.run("DELETE FROM renames WHERE file=? AND k=?", r.file, r.k);
      else next = Math.min(next, r.at + 30 * day);
    }
    const last = page.at(-1);
    const cursor: [string, string] | undefined = last && page.length === 128 ? [last.file, last.k] : undefined;
    return { cursor, next };
  }
  collectReceipts(now: number, offset = "") {
    const page = this.run<{ lower: string; items: ArrayBuffer }>(
      "SELECT lower,items FROM receipts WHERE lower>=? ORDER BY lower LIMIT 4",
      offset,
    );
    let next = Infinity;
    for (const row of page) {
      const keep: Uint8Array[] = [];
      let changed = false;
      for (const record of records(new Uint8Array(row.items))) {
        const at = timestamp(record);
        if (at <= receiptCutoff(now, 30)) {
          changed = true;
          continue;
        }
        keep.push(record);
        next = Math.min(next, at + 30 * day);
      }
      if (!changed) continue;
      if (!keep.length) this.run("DELETE FROM receipts WHERE lower=?", row.lower);
      else this.run("UPDATE receipts SET items=? WHERE lower=?", pack(keep), row.lower);
    }
    return { offset: page.length === 4 ? page.at(-1)!.lower + "!" : "", next };
  }
}
