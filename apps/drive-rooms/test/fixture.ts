import { Uploads } from "../src/uploads";
import { encodeReceipt } from "../src/receipts";
import { Room as Real } from "../src/index";
import { Storage, content, type Sweep } from "../src/storage";
import { example } from "./examples";
import type { Version } from "@zeros/protocol/drive/decide";
export { default } from "../src/index";
import { Organization as RealOrganization } from "../src/organization";

// Fixture-only counters include the quota keys, which don't pass through Storage.run.
function countKeys(kv: DurableObjectStorage["kv"]) {
  const counts = { reads: 0, rows: 0 };
  for (const method of ["get", "put", "delete"] as const) {
    const run = kv[method];
    Object.assign(kv, {
      [method]: (...args: unknown[]) => {
        if (method === "get") counts.reads++;
        else counts.rows++;
        return Reflect.apply(run, kv, args);
      },
    });
  }
  return counts;
}

export class Organization extends RealOrganization {
  private deliveries: string[] = [];
  private reject: boolean | "gone" | string[] = false;
  private n = 0;
  private counts = countKeys(this.ctx.storage.kv);
  private cursors: { rowsRead: number; rowsWritten: number }[] = [];
  constructor(ctx: DurableObjectState, env: ConstructorParameters<typeof RealOrganization>[1]) {
    super(ctx, env);
    const sql = ctx.storage.sql,
      exec = sql.exec.bind(sql);
    Object.assign(sql, {
      exec: (...args: Parameters<typeof exec>) => {
        const cursor = exec(...args);
        this.cursors.push(cursor);
        return cursor;
      },
    });
  }
  calls() {
    for (const cursor of this.cursors) {
      this.counts.rows += cursor.rowsWritten;
      this.counts.reads += cursor.rowsRead;
    }
    this.cursors = [];
    return { n: this.n, ...this.counts, reports: this.deliveries.length };
  }
  async reserve(...args: Parameters<RealOrganization["reserve"]>) {
    this.n++;
    return super.reserve(...args);
  }
  protected async publish(body: string) {
    this.deliveries.push(body);
    return this.reject === true ? false : this.reject === false ? true : this.reject;
  }
  nextReport() {
    return this.ctx.storage.getAlarm();
  }
  async trigger(now: number, reject: boolean | "gone" | string[] = false) {
    this.reject = reject;
    await this.report(now);
    return this.deliveries.map((body) => JSON.parse(body));
  }
}

// Only the Miniflare harness bundles this subclass. No network admin route.
export class Room extends Real {
  private keys = countKeys(this.ctx.storage.kv);
  private writes = 0;
  miscount(used: number) {
    // Simulate a drifting incremental counter, leaving the real heads intact.
    Object.assign(this.quota, { used });
  }
  private started = false;
  async claim(...args: Parameters<Real["claim"]>) {
    const result = await super.claim(...args);
    this.started = !!result;
    return result;
  }
  reloadUploads() {
    this.quota.held = 0;
    this.uploads = new Uploads(this.ctx.storage.sql, this.quota);
  }
  claimed() {
    return this.started;
  }
  private paused = false;
  private resume?: () => void;
  pauseOutput() {
    this.paused = true;
  }
  outputWaiting() {
    return !!this.resume;
  }
  resumeOutput() {
    this.resume?.();
    this.resume = undefined;
  }
  protected async fetchObject(...args: Parameters<Real["fetchObject"]>) {
    await super.fetchObject(...args);
    if (this.paused && args[2].output) {
      this.paused = false;
      await new Promise<void>((resolve) => {
        this.resume = resolve;
      });
    }
  }
  private simulated?: number;
  setTime(time: number) {
    this.simulated = time;
  }
  protected writeTime(now: number) {
    return this.simulated ?? now;
  }
  example(name: string) {
    return example(this.ctx.storage.sql, name);
  }
  async stats() {
    return {
      counter: this.store.counter,
      keys: this.keys,
      reads: this.store.reads + this.uploads.reads,
      writes: this.writes + this.store.writes + this.uploads.writes,
      size: this.ctx.storage.sql.databaseSize,
      alarm: await this.ctx.storage.getAlarm(),
      timed: !!this.wake,
    };
  }
  private cursor?: Sweep;
  async trim(bytes?: number) {
    const start = this.store.reads;
    const phase = this.cursor?.border === undefined ? "count" : "trim";
    this.cursor = (
      bytes === undefined
        ? await this.quota.collect(this.store, Date.now(), this.cursor)
        : this.store.collect(Date.now(), this.cursor, undefined, bytes)
    ).cursor;
    return { phase, more: !!this.cursor, reads: this.store.reads - start };
  }
  trigger(now: number) {
    return this.runAlarm(now);
  }
  cleanup(now: number) {
    let n: Sweep | undefined;
    do {
      n = this.store.collect(now, n).cursor;
    } while (n);
    let offset = "";
    do {
      offset = this.store.collectReceipts(now, offset).offset;
    } while (offset);
  }
  restart() {
    this.pages.clear();
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, "restart");
    this.writes += this.store.writes;
    this.store = new Storage(this.ctx.storage.sql);
  }
  rotate() {
    this.restart();
    this.resetAfterRestore();
  }
  // Generate an existing Drive without charging setup to the measured workload.
  seed(count: number) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const bytes = new TextEncoder().encode("initial\n");
    const digest = content(bytes);
    this.ctx.storage.transactionSync(() => {
      for (let n = 1; n <= count; n++) {
        const file = crypto.randomUUID();
        const path = n === 1 ? "MEMORY.md" : n === 2 ? "AGENTS.md" : "note" + n;
        const v: Version = {
          id: file + ":" + n + ":" + digest.sha256,
          file_id: file,
          change: n,
          number: 1,
          parent_id: null,
          second_parent_id: null,
          save_id: crypto.randomUUID(),
          kind: "saved",
          created_at: now,
          replaced_at: null,
          author: null,
          chat_id: null,
          workspace_id: null,
          machine_id: null,
          who: "person",
          ...digest,
        };
        sql.exec("INSERT INTO versions VALUES(?,?,?,?,?,0,NULL)", file, n, 1, JSON.stringify(v), bytes);
        sql.exec("INSERT INTO files VALUES(?,?,?,?,NULL,0)", file, path.toLowerCase(), path, n);
      }
    });
    this.restart();
  }
  many(path: string, count: number) {
    const sql = this.ctx.storage.sql;
    const v = this.store.fileAt(path)!;
    const data = this.store.read(v.id);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (let i = 0; i < count; i++) {
        v.parent_id = v.id;
        v.change = ++this.store.counter;
        v.id = v.file_id + ":" + v.change + ":" + v.sha256;
        v.number++;
        v.created_at = now;
        v.save_id = crypto.randomUUID();
        sql.exec(
          "INSERT INTO versions VALUES(?,?,?,?,?,0,NULL)",
          v.file_id,
          v.change,
          v.number,
          JSON.stringify(v),
          data,
        );
      }
      sql.exec("UPDATE files SET seq=? WHERE file=?", v.change, v.file_id);
    });
  }
  growHistory(from: number, count: number) {
    for (let i = from; i < from + count; i++) this.many(i === 1 ? "memory.md" : i === 2 ? "agents.md" : "note" + i, 99);
  }
  // Direct seed only. Use the real record layout and a uniform UUID range
  // partition. Leave room for splits as production pages do.
  growReceipts(from: number, to: number, total: number) {
    const sql = this.ctx.storage.sql;
    const stamp = Date.now() - 29 * 86400000;
    const sample = encodeReceipt(
      crypto.randomUUID(),
      { drive_id: "seed", file_id: crypto.randomUUID(), saved_id: null, result: "same", request: "seed" },
      stamp,
    );
    this.ctx.storage.transactionSync(() => {
      for (let first = from; first < to; first += 900) {
        const count = Math.min(900, to - first);
        const page = new Uint8Array(count * sample.length);
        const view = new DataView(page.buffer);
        for (let i = 0; i < count; i++) {
          const offset = i * sample.length;
          page.set(sample, offset);
          view.setUint32(offset, Math.floor(((first + i) * 2 ** 32) / total));
        }
        sql.exec(
          "INSERT INTO receipts VALUES(?,?)",
          first ? view.getUint32(0).toString(16).padStart(8, "0") : "",
          page.buffer,
        );
      }
    });
  }
  maintenance(trim: boolean) {
    const now = Date.now();
    const cursor = trim ? { file: "~", seq: 0, hours: {}, total: 1, border: Math.floor(now / 3600000) + 1 } : undefined;
    this.ctx.storage.transactionSync(() => {
      this.store.collect(now, cursor);
      if (!trim) this.store.collectReceipts(now);
    });
  }
  async audit(after = 0, drive?: string) {
    const rows = this.ctx.storage.sql.exec("SELECT seq,data,meta FROM versions WHERE seq>? ORDER BY seq", after);
    const ids: string[] = [];
    let n = after;
    for (const row of rows) {
      if (row.seq !== ++n) throw Error("counter gap");
      const v = JSON.parse(String(row.meta)) as Version;
      if (
        (v.number === 1 && v.who === "person") ||
        v.kind === "merged" ||
        (v.kind === "beside" && v.parent_id?.split(":")[0] !== v.file_id)
      )
        continue;
      if (row.data === null) {
        const object = await this.env.FILES!.get(drive + "/" + v.sha256);
        if (!object) throw Error("Missing body");
        row.data = await object.arrayBuffer();
        if (content(new Uint8Array(row.data as ArrayBuffer)).sha256 !== v.sha256) throw Error("Bad body");
      }
      const mark = new TextDecoder()
        .decode(row.data as ArrayBuffer)
        .trim()
        .split(" ")[0];
      ids.push(v.save_id + " " + mark);
    }
    return ids;
  }
  snapshot(restore: boolean) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const table of ["versions", "files", "receipts", "state"]) {
        if (!restore) sql.exec("CREATE TABLE previous_" + table + " AS SELECT * FROM " + table);
        else {
          sql.exec("DELETE FROM " + table);
          sql.exec("INSERT INTO " + table + " SELECT * FROM previous_" + table);
        }
      }
    });
    if (restore) this.rotate();
  }
}
