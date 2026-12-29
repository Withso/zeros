import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  prepare,
  combine,
  complete,
  type Operation,
  type DriveView,
  type Receipt,
  type Answer,
} from "@zeros/protocol/drive/rules";
import { checkContent, pathKey, Refusal } from "@zeros/protocol/drive/names";
import { retainFile, retainVersion, receiptCutoff, budgetRemovals } from "@zeros/protocol/drive/retention";
import type { Entry, Version } from "@zeros/protocol/drive/decide";

export const limits = { bytes: 65536, textBytes: 65536, files: 100000 };
export const hash = (bytes: Uint8Array) => bytesToHex(sha256(bytes));
type SqlValue = string | number | null | ArrayBuffer;
type Row = Record<string, SqlValue>;
interface Saved {
  key: string;
  receipt: Receipt;
  at: number;
}
type Snapshot = { meta: string; seq: number; fragment: number; data: ArrayBuffer };
type FileRow = { meta: string; path: string; deleted_at: number | null };
function head(row: FileRow | undefined): Entry | undefined {
  if (row) return { ...JSON.parse(row.meta), path: row.path, deleted_at: row.deleted_at };
}
const heads = "SELECT v.meta,f.path,f.deleted_at FROM files f JOIN versions v ON v.file=f.file AND v.seq=f.seq ";
const day = 86400000;

export const content = (data: Uint8Array) => ({ sha256: hash(data), bytes: data.length });
export type Start = { version: Version; data: Uint8Array };

// A shard holds full UUIDs. The hash chooses a page only, never identity.
// Split full pages instead of growing a single SQL value indefinitely.
function shard(key: string) {
  return parseInt(key[0], 16) % 4;
}
function tag(key: string) {
  return parseInt(key.slice(1, 6), 16);
}
function tags(items: Saved[]) {
  return items.map((item) => tag(item.key)).join(",");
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
      "CREATE TABLE IF NOT EXISTS files(file TEXT PRIMARY KEY,k TEXT,path TEXT NOT NULL,seq INTEGER NOT NULL,deleted_at INTEGER,bulk INTEGER DEFAULT 0) WITHOUT ROWID",
      "CREATE UNIQUE INDEX IF NOT EXISTS live ON files(k) WHERE k IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS changed ON files(seq)",
      "CREATE TABLE IF NOT EXISTS versions(file TEXT,seq INTEGER,number INTEGER,meta TEXT,data BLOB,fragment INTEGER,PRIMARY KEY(file,seq)) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS receipts(shard INTEGER,part INTEGER,tags TEXT,items TEXT,PRIMARY KEY(shard,part)) WITHOUT ROWID",
      "CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY,sign TEXT,forgotten INTEGER)",
    ])
      sql.exec(q);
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
  version(id: string): Version | undefined {
    if (this.supplied?.version.id === id) return this.supplied.version;
    const [file, seq] = id.split(":");
    if (!Number.isSafeInteger(Number(seq))) return;
    const row = this.run("SELECT meta FROM versions WHERE file=? AND seq=?", file, Number(seq))[0];
    if (row) {
      const v = JSON.parse(String(row.meta)) as Version;
      if (v.id === id) return v;
    }
  }
  // Negative cache only. Stale bits after expiry cost a lookup, never a lost save.
  private seen?: Uint8Array;
  private remember(n: number) {
    this.seen![n >> 3] |= 1 << (n & 7);
  }
  private receipts(key: string) {
    if (!this.seen) {
      this.seen = new Uint8Array(1 << 17);
      for (const row of this.sql.exec("SELECT tags FROM receipts"))
        for (const n of String(row.tags).split(",")) this.remember(Number(n));
    }
    const n = tag(key);
    if (!(this.seen[n >> 3] & (1 << (n & 7)))) return [];

    return this.run("SELECT items FROM receipts WHERE shard=? AND instr(items,?)>0", shard(key), key);
  }
  save(key: string) {
    const waiting = this.pending.get(key);
    if (waiting) return waiting.receipt;
    for (const row of this.receipts(key)) {
      const saved = (JSON.parse(String(row.items)) as Saved[]).find((s) => s.key === key);
      if (saved) return saved.receipt;
    }
  }
  flush() {
    const groups = new Map<number, Saved[]>();
    for (const item of this.pending.values()) {
      this.remember(tag(item.key));
      const k = shard(item.key);
      const g = groups.get(k) ?? [];
      g.push(item);
      groups.set(k, g);
    }
    for (const [k, items] of groups) {
      const last = this.run(
        "SELECT part,length(items) size FROM receipts WHERE shard=? ORDER BY part DESC LIMIT 1",
        k,
      )[0];
      const part = last ? Number(last.part) + (Number(last.size) > 64000 ? 1 : 0) : 0;
      const pack = JSON.stringify(items);
      this.run(
        "INSERT INTO receipts VALUES(?,?,?,?) ON CONFLICT(shard,part) DO UPDATE SET tags=tags||','||excluded.tags,items=substr(items,1,length(items)-1)||','||substr(excluded.items,2)",
        k,
        part,
        tags(items),
        pack,
      );
    }
    this.pending.clear();
  }
  prior(file: string, base: string | null, sha: string) {
    const row = this.run(
      "SELECT meta FROM versions WHERE file=? AND json_extract(meta,'$.parent_id') IS ? AND json_extract(meta,'$.sha256')=? AND json_extract(meta,'$.kind')='saved' LIMIT 1",
      file,
      base,
      sha,
    )[0];
    return row ? (JSON.parse(String(row.meta)) as Version) : undefined;
  }
  group(v: Entry) {
    const first = this.run(
      "SELECT meta,length(data) n FROM versions WHERE file=? AND number=? ORDER BY seq LIMIT 1",
      v.file_id,
      v.number,
    )[0];
    const original = JSON.parse(String(first.meta)) as Version;
    return { started: original.created_at, baseBytes: original.bytes - Number(first.n), baseHash: null };
  }
  read(id: string) {
    if (this.supplied?.version.id === id) return this.supplied.data;
    const v = this.version(id);
    if (!v) throw new Refusal("gone", "Missing version.");
    if (this.cached?.id === id) return this.cached.bytes;
    const bytes = new Uint8Array(v.bytes);
    let remaining = v.bytes;
    const rows = this.sql.exec<Snapshot>(
      "SELECT * FROM versions WHERE file=? AND seq<=? ORDER BY seq DESC",
      v.file_id,
      v.change,
    );
    for (const row of rows) {
      remaining -= row.data.byteLength;
      bytes.set(new Uint8Array(row.data), remaining);
      if (!row.fragment) break;
    }
    this.reads += rows.rowsRead;
    if (remaining !== 0 || hash(bytes) !== v.sha256) throw Error("content");
    return bytes;
  }
  list(bin = false, after = 0, limit = 256) {
    return this.run<FileRow>(
      heads + "WHERE f.deleted_at IS " + (bin ? "NOT NULL" : "NULL") + " AND f.seq>? ORDER BY f.seq LIMIT ?",
      after,
      limit,
    ).map((row) => head(row)!);
  }
  changes(after: number, limit = 256) {
    return this.run<FileRow>(heads + "WHERE f.seq>? ORDER BY f.seq LIMIT ?", after, limit).map((row) => head(row)!);
  }
  history(file: string, before = Number.MAX_SAFE_INTEGER, limit = 256) {
    return this.run(
      "SELECT meta,max(seq) FROM versions WHERE file=? AND number<? GROUP BY number ORDER BY number DESC LIMIT ?",
      file,
      before,
      limit,
    ).map((r) => JSON.parse(String(r.meta)) as Version);
  }
  apply(op: Operation, bytes: Uint8Array, now: number, start?: Start, bulk = false): Answer {
    this.supplied = start;
    try {
      if (bytes.length > limits.bytes) throw new Refusal("size", "Large file.");
      checkContent(bytes);
      if (
        (op.operation === "save" || op.operation === "add") &&
        (op.content.bytes !== bytes.length || op.content.sha256 !== hash(bytes))
      )
        throw Error("digest");
      const prepared = prepare(this, op, now, limits);
      if ("answer" in prepared) return prepared.answer;
      const { head: current, merge, read } = prepared;
      const before = merge?.current ?? read;
      const previous = before ? this.read(before.id) : undefined;
      const combined = combine(prepared, bytes, previous, merge ? this.read(merge.start.id) : undefined);
      if (combined) checkContent(combined.bytes);
      const plan = complete(this, prepared, {
        now,
        counter: this.counter,
        ids: { file: crypto.randomUUID(), first: crypto.randomUUID(), second: crypto.randomUUID() },
        combined: combined && content(combined.bytes),
        fragment: combined?.fragment,
      });
      const { rows, paths, result, saved, receipt } = plan;
      // Include the lookup key in each opaque version id. No secondary index
      // on versions is needed, even for an immutable prefix of an append.
      const ids = new Map(rows.map((v) => [v.id, v.file_id + ":" + v.change + ":" + v.sha256]));
      for (const v of rows) {
        v.id = ids.get(v.id)!;
        if (v.second_parent_id) v.second_parent_id = ids.get(v.second_parent_id) ?? v.second_parent_id;
        const payload =
          v.kind === "added"
            ? plan.addition!.fragment
            : v.kind === "merged"
              ? combined!.bytes
              : v.kind === "restored" || v.kind === "deleted" || (v.kind === "beside" && v.parent_id === current?.id)
                ? (previous ?? this.read(current!.id))
                : bytes;
        this.run(
          "INSERT INTO versions VALUES(?,?,?,?,?,?)",
          v.file_id,
          v.change,
          v.number,
          JSON.stringify(v),
          payload.slice().buffer as ArrayBuffer,
          v.kind === "added" ? 1 : 0,
        );
        if (v.replaced_at !== null) continue;
        const path = paths.get(v.file_id) ?? current!.path;
        if (v.kind === "deleted") {
          this.run(
            "UPDATE files SET k=NULL,seq=?,deleted_at=?,bulk=? WHERE file=?",
            v.change,
            now,
            Number(bulk),
            v.file_id,
          );
          this.live--;
        } else if (paths.has(v.file_id)) {
          this.run(
            "INSERT INTO files VALUES(?,?,?,?,NULL,0) ON CONFLICT(file) DO UPDATE SET k=excluded.k,path=excluded.path,seq=excluded.seq,deleted_at=NULL,bulk=0",
            v.file_id,
            pathKey(path),
            path,
            v.change,
          );
          this.live++;
        } else this.run("UPDATE files SET seq=? WHERE file=?", v.change, v.file_id);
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
  // One bounded page per alarm. The following version supplies the
  // replacement time without a write to the old row on every save.
  collect(now: number, cursor = 0, pins = new Set<string>()) {
    const page = this.run<Row>("SELECT file,seq,deleted_at,bulk FROM files WHERE seq>? ORDER BY seq LIMIT 32", cursor);
    let next = Infinity;
    for (const row of page) {
      const file = String(row.file);
      const deleted_at = row.deleted_at as number | null;
      const rule = retainFile({ deleted_at, bulk: Number(row.bulk) }, now);
      if (rule === "protect") {
        next = Math.min(next, deleted_at! + 30 * day);
        continue;
      }
      const expire = rule === "expire";
      const history = this.history(file, undefined, Number.MAX_SAFE_INTEGER);
      let replacement: number | null = null;

      const removals: Version[] = [];
      for (const v of history) {
        const pinned =
          pins.has(v.id) ||
          (v.kind === "added" &&
            Array.from(pins).some((id) => id.startsWith(file + ":") && this.version(id)?.number === v.number));
        const verdict = retainVersion({ ...v, replaced_at: replacement, pinned }, now);
        if (expire || verdict === "remove") removals.push(v);
        else if (replacement !== null && !pinned)
          next = Math.min(
            next,
            replacement + (Math.floor(replacement / day) > Math.floor(v.created_at / day) ? 30 * day : day + 1),
          );
        replacement = v.created_at;
      }
      if (expire) {
        this.run("DELETE FROM versions WHERE file=?", file);
        this.run("DELETE FROM files WHERE file=?", file);
        this.forgotten = Math.max(this.forgotten, Number(row.seq));
        this.run("UPDATE state SET forgotten=?", this.forgotten);
        continue;
      }
      if (deleted_at !== null) next = Math.min(next, deleted_at + 30 * day);
      if (removals.length) this.remove(file, history, new Set(removals.map((v) => v.number)));
    }
    return { cursor: page.length === 32 ? Number(page.at(-1)!.seq) : 0, next };
  }
  private remove(file: string, history: Version[], removed: Set<number>) {
    let olderRemoved = false;
    // Before dropping a base, move its bytes to the next surviving
    // fragment. Prefixes in a retained minute remain addressable.
    for (const v of history.reverse()) {
      if (!removed.has(v.number) && olderRemoved && v.kind === "added") {
        const first = this.run(
          "SELECT meta FROM versions WHERE file=? AND number=? ORDER BY seq LIMIT 1",
          file,
          v.number,
        )[0];
        const firstVersion = JSON.parse(String(first.meta)) as Version;
        this.run(
          "UPDATE versions SET data=?,fragment=0 WHERE file=? AND seq=?",
          this.read(firstVersion.id).buffer as ArrayBuffer,
          file,
          firstVersion.change,
        );
      }
      olderRemoved = removed.has(v.number);
    }
    for (const number of removed) this.run("DELETE FROM versions WHERE file=? AND number=?", file, number);
  }
  // Only inspect the global order when the entire SQLite database could
  // plausibly exceed the history budget. Never evict a current or bulk row.
  trim(limit = 5_000_000_000) {
    if (this.sql.databaseSize <= limit) return false;
    const candidates = this.run<{ file: string; number: number; bytes: number; total: number }>(`
 WITH groups AS (
 SELECT v.file,v.number,json_extract(v.meta,'$.bytes') bytes,
 json_extract(v.meta,'$.created_at') created,max(v.seq) seq
 FROM versions v JOIN files f ON f.file=v.file WHERE f.bulk=0 GROUP BY v.file,v.number
 ), history AS (
 SELECT *,lead(created) OVER (PARTITION BY file ORDER BY number) replaced FROM groups
 )
 SELECT file,number,bytes,sum(bytes) OVER () total FROM history
 WHERE replaced IS NOT NULL ORDER BY replaced,seq LIMIT 32`);
    const removals = budgetRemovals(candidates, candidates[0]?.total ?? 0, limit);
    const files = new Map<string, Set<number>>();
    for (const row of removals) {
      const group = files.get(row.file) ?? new Set<number>();
      group.add(row.number);
      files.set(row.file, group);
    }
    for (const [file, removed] of files)
      this.remove(file, this.history(file, undefined, Number.MAX_SAFE_INTEGER), removed);
    return removals.length === 32;
  }
  collectReceipts(now: number, offset = 0) {
    const page = this.run("SELECT * FROM receipts WHERE shard*1000000+part>=? ORDER BY shard,part LIMIT 32", offset);
    let next = Infinity;
    for (const row of page) {
      const records = JSON.parse(String(row.items)) as Saved[];
      const keep = records.filter((r) => r.at > receiptCutoff(now, 30));
      if (keep.length) next = Math.min(next, keep[0].at + 30 * day);
      if (!keep.length) this.run("DELETE FROM receipts WHERE shard=? AND part=?", row.shard, row.part);
      else if (keep.length < records.length)
        this.run("UPDATE receipts SET items=? WHERE shard=? AND part=?", JSON.stringify(keep), row.shard, row.part);
    }
    return {
      offset: page.length === 32 ? Number(page.at(-1)!.shard) * 1000000 + Number(page.at(-1)!.part) + 1 : 0,
      next,
    };
  }
}
