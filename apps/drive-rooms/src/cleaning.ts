import type { Version } from "@zeros/protocol/drive/decide";
import { create, inline, maxPack, verified } from "./objects";
import { content, type Storage } from "./storage";
import type { Uploads } from "./uploads";

const day = 86400000;
const grace = 7 * day + 3600000;
const pageSize = 128;

type Scan = {
  heads: boolean;
  file: string;
  seq: number;
  cutoff: number;
  upper: number;
  pending: boolean;
  items: { id: string; fragment: number }[];
  size: number;
};
type Count = { cursor?: string; total: number; unused: number; fresh: number; round: string; remaining?: number };
type Pass = { scan?: Scan; count: Count; next: number };
const large = "json_extract(meta,'$.bytes')>" + inline;
const packed = "typeof(data)='text'";

export class Cleaning {
  private deleting = new Set<string>();
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS unused(key TEXT PRIMARY KEY,since INTEGER NOT NULL) WITHOUT ROWID");
    this.sql.exec("CREATE TABLE IF NOT EXISTS candidates(key TEXT PRIMARY KEY,round TEXT,hold INTEGER) WITHOUT ROWID");
    this.sql.exec("CREATE INDEX IF NOT EXISTS by_round ON candidates(round,key)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS large_objects ON versions(json_extract(meta,'$.sha256')) WHERE " + large);
    this.sql.exec("CREATE INDEX IF NOT EXISTS packs ON versions(json_extract(data,'$.key')) WHERE " + packed);
  }
  reset() {
    this.storage.kv.delete("pass");
    this.sql.exec("DELETE FROM unused");
    this.sql.exec("DELETE FROM candidates WHERE hold IS NULL");
  }
  // A key can come back and disappear again between two inventories.
  // Cancel its old clock before it can be reused, including conditional PUTs.
  use(key: string, now = Date.now()) {
    if (
      this.deleting.has(key) ||
      this.sql.exec("SELECT 1 FROM candidates WHERE key=? AND hold>?", key, now).toArray().length
    )
      return false;
    this.sql.exec("DELETE FROM candidates WHERE key=?", key);
    this.sql.exec("DELETE FROM unused WHERE key=?", key);
    return true;
  }
  private referenced(key: string, uploads: Uploads) {
    if (key.startsWith("packs/"))
      return !!this.sql
        .exec("SELECT 1 FROM versions WHERE " + packed + " AND json_extract(data,'$.key')=? LIMIT 1", key)
        .toArray().length;
    return (
      uploads.uses(key) ||
      !!this.sql
        .exec("SELECT 1 FROM versions WHERE " + large + " AND json_extract(meta,'$.sha256')=? LIMIT 1", key)
        .toArray().length
    );
  }
  private async pack(scan: Scan, store: Storage, bucket: R2Bucket, drive: string) {
    // Live heads in change order share the same boundaries as a list.
    // Then walk the primary key for older versions and the bin.
    type Row = { meta: string; n: number; local: number; seq: number };
    const rows = (
      scan.heads
        ? this.sql.exec<Row>(
            "SELECT f.seq,v.meta,length(v.data) n,typeof(v.data)='blob' local FROM files f CROSS JOIN versions v ON v.file=f.file AND v.seq=coalesce(f.version_seq,f.seq) WHERE f.seq>? AND f.seq<=? AND f.deleted_at IS NULL ORDER BY f.seq LIMIT ?",
            scan.seq,
            scan.upper,
            pageSize,
          )
        : this.sql.exec<Row>(
            "SELECT seq,meta,length(data) n,typeof(data)='blob' local FROM versions WHERE (file,seq)>(?,?) ORDER BY file,seq LIMIT ?",
            scan.file,
            scan.seq,
            pageSize,
          )
    ).toArray();
    // Keep only ids across alarms so a few edits among a million old
    // versions still share a pack. No text is duplicated in the cursor.
    let done = rows.length < pageSize;
    for (const row of rows) {
      const v = JSON.parse(row.meta) as Version;
      if (row.local && v.bytes <= inline && v.change <= scan.upper && v.created_at <= scan.cutoff) {
        if (scan.size + v.bytes > maxPack || scan.items.length === pageSize) {
          done = false;
          break;
        }
        scan.items.push({ id: v.id, fragment: row.n });
        scan.size += v.bytes;
      } else if (row.local && v.bytes <= inline) scan.pending = true;
      scan.file = v.file_id;
      scan.seq = row.seq;
    }
    if (!done && scan.items.length < pageSize && scan.size + inline <= maxPack) return false;
    if (scan.items.length) {
      await this.writePack(scan, store, bucket, drive);
      scan.items = [];
      scan.size = 1;
    }
    if (done && scan.heads && store.counter > store.count()) {
      scan.heads = false;
      scan.file = "";
      scan.seq = 0;
      return false;
    }
    return done;
  }
  private async writePack(scan: Scan, store: Storage, bucket: R2Bucket, drive: string) {
    const data = new Uint8Array(scan.size);
    data[0] = 1; // Format byte, including for a pack of empty texts.
    const parts: { v: Version; offset: number; fragment: number }[] = [];
    let size = 1;
    for (const { id, fragment } of scan.items) {
      // An interrupted last page may already have published the pack
      // before the bucket inventory failed. Skip those rows on replay.
      const v = store.version(id, true);
      if (!v) continue;
      const bytes = store.read(id);
      parts.push({ v, offset: size, fragment });
      data.set(bytes, size);
      size += bytes.length;
    }
    if (!parts.length) return;
    const payload = data.subarray(0, size);
    const info = content(payload);
    const key = "packs/" + info.sha256;
    const name = drive + "/" + key;
    if (!this.use(key)) throw Error("retry");
    await create(bucket, name, info, payload);
    await verified(bucket, name, info);
    this.storage.transactionSync(() => {
      // Newest first. Only a child outside this pack needs a local anchor.
      for (const { v, offset, fragment } of parts.reverse()) store.archive(v, { key, size, offset, fragment });
    });
  }
  private async inventory(pass: Pass, uploads: Uploads, bucket: R2Bucket, drive: string, now: number) {
    const { count } = pass;
    const prefix = drive + "/";
    const page = await bucket.list({ prefix, limit: pageSize, cursor: count.cursor });
    this.storage.transactionSync(() => {
      for (const object of page.objects) {
        const key = object.key.slice(prefix.length);
        if (!object.key.startsWith(prefix) || !/^(packs\/)?[0-9a-f]{64}$/.test(key)) continue;
        count.total++;
        if (this.referenced(key, uploads)) {
          this.use(key);
          continue;
        }
        count.unused++;
        const mark = this.sql.exec<{ since: number }>("SELECT since FROM unused WHERE key=?", key).toArray()[0];
        if (!mark) {
          this.sql.exec("INSERT INTO unused VALUES(?,?)", key, now);
          count.fresh++;
        } else if (mark.since < now - grace) {
          this.sql.exec(
            "INSERT INTO candidates VALUES(?,?,NULL) ON CONFLICT(key) DO UPDATE SET round=excluded.round WHERE hold IS NULL OR hold<=?",
            key,
            count.round,
            now,
          );
        }
      }
      if (page.truncated) count.cursor = page.cursor;
      else {
        count.remaining = 0;
        const kv = this.storage.kv;
        if (count.total >= 20 && count.fresh * 4 > count.total) {
          kv.put("pauseUntil", now + 7 * day);
          console.warn("Drive cleanup paused for seven days", { newlyUnused: count.fresh, total: count.total });
        } else if ((kv.get<number>("pauseUntil") ?? 0) <= now && (kv.get<number>("lastDeletion") ?? 0) + day <= now) {
          count.remaining = Math.max(20, Math.floor(count.total / 20));
        }
      }
      // Commit the count with the marks. Replaying half a page must not
      // turn a sudden drop into a collection of old marks.
      this.storage.kv.put("pass", pass);
    });
  }
  private async remove(pass: Pass, uploads: Uploads, bucket: R2Bucket, drive: string, now: number) {
    const { count } = pass;
    const keys: string[] = [];
    const limit = Math.min(count.remaining!, pageSize);
    const rows = this.sql
      .exec<{ key: string }>("SELECT key FROM candidates WHERE round=? ORDER BY key LIMIT ?", count.round, limit)
      .toArray();
    for (const { key } of rows) {
      if (this.referenced(key, uploads)) this.use(key);
      else keys.push(key);
    }
    if (keys.length) {
      this.storage.transactionSync(() => {
        for (const key of keys)
          this.sql.exec("UPDATE candidates SET round=NULL,hold=? WHERE key=?", Date.now() + 600000, key);
        count.remaining! -= keys.length;
        this.storage.kv.put("lastDeletion", now);
        this.storage.kv.put("pass", pass);
      });
      this.deleting = new Set(keys);
      try {
        // A late delete can outlive the room that sent it. Commit the
        // exclusion and spend the budget before issuing the request.
        await this.storage.sync();
        await bucket.delete(keys.map((key) => drive + "/" + key));
      } catch (error) {
        this.storage.kv.delete("pass");
        for (const key of keys) this.sql.exec("UPDATE candidates SET hold=? WHERE key=?", Date.now() + 600000, key);
        throw error;
      } finally {
        this.deleting.clear();
      }
      for (const key of keys) this.use(key, Number.MAX_SAFE_INTEGER);
      count.unused -= keys.length;
    }
    return rows.length < limit || !count.remaining;
  }
  // One bounded SQL page and at most one LIST per alarm. A failed readback
  // or a restart repeats only the unfinished page, with the same object key.
  async step(store: Storage, uploads: Uploads, bucket: R2Bucket, drive: string, now: number, pressure: boolean) {
    const prior = this.storage.kv.get<Pass>("pass");
    const pass: Pass = prior?.count.round
      ? prior
      : {
          scan: {
            heads: true,
            file: "",
            seq: 0,
            upper: store.counter,
            cutoff: pressure ? now : now - day,
            pending: false,
            items: [],
            size: 1,
          },
          count: { total: 0, unused: 0, fresh: 0, round: crypto.randomUUID() },
          next: Infinity,
        };
    if (pass.scan && (await this.pack(pass.scan, store, bucket, drive))) {
      if (pass.scan.pending) pass.next = now + day;
      delete pass.scan;
    }
    if (pass.scan) {
      this.storage.kv.put("pass", pass);
      return null;
    }
    if (pass.count.remaining === undefined) await this.inventory(pass, uploads, bucket, drive, now);
    if (pass.count.remaining === undefined) return null;
    if (pass.count.remaining && !(await this.remove(pass, uploads, bucket, drive, now))) return null;
    this.storage.kv.delete("pass");
    return pass.count.unused ? now + day : pass.next;
  }
}
