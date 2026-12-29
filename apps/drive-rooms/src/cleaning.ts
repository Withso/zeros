import type { Version } from "@zeros/protocol/drive/decide";
import { create, inline, maxPack, verified } from "./objects";
import { content, type Storage } from "./storage";
import type { Uploads } from "./uploads";

const day = 86400000;
const grace = 7 * day + 3600000;
const pageSize = 128;

type Scan = {
  file: string;
  seq: number;
  cutoff: number;
  upper: number;
  pending: boolean;
  items: { id: string; fragment: number }[];
  size: number;
};
type Count = { cursor?: string; total: number; unused: number; eligible: string[] };
type Pass = { scan?: Scan; count: Count; next: number };
const large = "json_extract(meta,'$.bytes')>" + inline;
const packed = "typeof(data)='text'";

export class Cleaning {
  private deleting = new Set<string>();
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS unused(key TEXT PRIMARY KEY,since INTEGER NOT NULL) WITHOUT ROWID");
    this.sql.exec("CREATE INDEX IF NOT EXISTS large_objects ON versions(json_extract(meta,'$.sha256')) WHERE " + large);
    this.sql.exec("CREATE INDEX IF NOT EXISTS packs ON versions(json_extract(data,'$.key')) WHERE " + packed);
  }
  reset() {
    this.storage.kv.delete("pass");
    this.sql.exec("DELETE FROM unused");
  }
  // A key can come back and disappear again between two inventories.
  // Cancel its old clock before it can be reused, including conditional PUTs.
  use(key: string) {
    if (this.deleting.has(key)) return false;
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
    const rows = this.sql
      .exec<{
        meta: string;
        n: number;
        local: number;
      }>(
        "SELECT meta,length(data) n,typeof(data)='blob' local FROM versions WHERE (file,seq)>(?,?) ORDER BY file,seq LIMIT ?",
        scan.file,
        scan.seq,
        pageSize,
      )
      .toArray();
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
      scan.seq = v.change;
    }
    if (!done && scan.items.length < pageSize && scan.size + inline <= maxPack) return false;
    if (scan.items.length) {
      await this.writePack(scan, store, bucket, drive);
      scan.items = [];
      scan.size = 1;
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
  private async inventory(count: Count, uploads: Uploads, bucket: R2Bucket, drive: string, now: number) {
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
        this.sql.exec("INSERT OR IGNORE INTO unused VALUES(?,?)", key, now);
        if (
          count.eligible.length < 20 &&
          this.sql.exec("SELECT 1 FROM unused WHERE key=? AND since<?", key, now - grace).toArray().length
        )
          count.eligible.push(key);
      }
    });
    if (page.truncated) {
      count.cursor = page.cursor;
      return false;
    }
    if (count.total >= 20 && count.unused * 20 > count.total) {
      console.warn("Drive cleanup stopped", { unused: count.unused, total: count.total });
      return true;
    }
    // Never retry an uncertain deletion in the same night. Check the marks
    // and the complete history again after the last asynchronous list.
    if ((this.storage.kv.get<number>("lastDeletion") ?? 0) + day > now) return true;
    const keys = count.eligible.filter(
      (key) =>
        !this.referenced(key, uploads) &&
        this.sql.exec("SELECT 1 FROM unused WHERE key=? AND since<?", key, now - grace).toArray().length,
    );
    if (keys.length) {
      this.storage.kv.put("lastDeletion", now);
      this.deleting = new Set(keys);
      try {
        await bucket.delete(keys.map((key) => prefix + key));
        for (const key of keys) this.sql.exec("DELETE FROM unused WHERE key=?", key);
        count.unused -= keys.length;
      } finally {
        this.deleting.clear();
      }
    }
    return true;
  }
  // One bounded SQL page and at most one LIST per alarm. A failed readback
  // or a restart repeats only the unfinished page, with the same object key.
  async step(store: Storage, uploads: Uploads, bucket: R2Bucket, drive: string, now: number, pressure: boolean) {
    const pass = this.storage.kv.get<Pass>("pass") ?? {
      scan: {
        file: "",
        seq: 0,
        upper: store.counter,
        cutoff: pressure ? now : now - day,
        pending: false,
        items: [],
        size: 1,
      },
      count: { total: 0, unused: 0, eligible: [] },
      next: Infinity,
    };
    if (pass.scan && (await this.pack(pass.scan, store, bucket, drive))) {
      if (pass.scan.pending) pass.next = now + day;
      delete pass.scan;
    }
    if (!pass.scan && (await this.inventory(pass.count, uploads, bucket, drive, now))) {
      this.storage.kv.delete("pass");
      return pass.count.unused ? now + day : pass.next;
    }
    this.storage.kv.put("pass", pass);
    return null;
  }
}
