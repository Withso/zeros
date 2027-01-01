import { NeedObject, Objects } from "../src/objects";
import { Quota } from "../src/quota";
import { Uploads } from "../src/uploads";
import { encodeReceipt } from "../src/receipts";
import { Room as Real } from "../src/index";
import { Storage, content, type Sweep } from "../src/storage";
import { example } from "./examples";
import type { Version } from "@zeros/protocol/drive/decide";
import worker from "../src/index";

// Local-only timing and fault injection at the Worker boundary.
export default {
  async fetch(request: Request, env: Parameters<typeof worker.fetch>[1]) {
    const path = new URL(request.url).pathname;
    if (!path.endsWith("/texts") && !(path.includes("/content/") && request.headers.get("X-Test-Get") === "fail"))
      return worker.fetch(request, env);
    let gets = 0;
    const mode = request.headers.get("X-Test-Get");
    const bucket = env.FILES!;
    const files = new Proxy(bucket, {
      get(target, key) {
        if (key !== "get") return Reflect.get(target, key);
        return async (...args: Parameters<R2Bucket["get"]>) => {
          gets++;
          if (mode === "fail") throw Error("offline");
          if (mode === "delay") await new Promise((resolve) => setTimeout(resolve, 20));
          return Reflect.apply(target.get, target, args);
        };
      },
    });
    const response = await worker.fetch(request, { ...env, FILES: files });
    response.headers.set("X-Test-Gets", String(gets));
    return response;
  },
};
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
  exhaustMoves() {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO move_window VALUES(1,?,2000)", Date.now() + 3600000);
  }
  async stats() {
    return {
      counter: this.store.counter,
      aliases: this.ctx.storage.sql.exec("SELECT count(*) AS n FROM renames").one().n,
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
  private fail = "";
  private high = false;
  private barrier?: () => void;
  private gets = 0;
  async remaining() {
    const s = this.ctx.storage;
    return {
      tables: s.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf%' AND name!='__miniflare_do_name'",
        )
        .toArray()
        .map((row) => row.name),
      keys: Array.from(s.kv.list(), ([k]) => k),
      alarm: await s.getAlarm(),
    };
  }
  crash() {
    this.ctx.abort("Simulated room restart");
  }
  inject(kind: string) {
    this.fail = kind;
  }
  waiting() {
    return !!this.barrier;
  }
  unblock() {
    this.fail = "";
    this.barrier?.();
    this.barrier = undefined;
  }
  getCount() {
    return this.gets;
  }
  protected get bucket() {
    const bucket = super.bucket!;
    return new Proxy(bucket, {
      get:
        (target, method) =>
        async (...args: unknown[]) => {
          if (method === "get") this.gets++;
          if (method === this.fail) throw Error("storage unavailable");
          if ("pause-" + String(method) === this.fail)
            await new Promise<void>((resolve) => {
              this.barrier = resolve;
            });
          const result = await Reflect.apply(Reflect.get(target, method), target, args);
          if (this.fail === "corrupt" && method === "get" && result) {
            const data = new Uint8Array(await (result as R2ObjectBody).arrayBuffer());
            data[0] ^= 1;
            return { size: data.length, body: true, arrayBuffer: async () => data.buffer };
          }
          return result;
        },
    });
  }
  setPressure(value: boolean) {
    this.high = value;
  }
  protected get pressure() {
    return this.high || super.pressure;
  }
  async checkAll() {
    const all = this.ctx.storage.sql.exec<{ meta: string }>("SELECT meta FROM versions").toArray();
    for (const row of all) {
      const v = JSON.parse(row.meta) as Version;
      const objects = new Objects();
      let data;
      try {
        data = v.bytes > 65536 ? objects.read(v) : this.store.read(v.id);
      } catch (request) {
        if (!(request instanceof NeedObject)) throw request;
        await objects.fetch(this.bucket, this.quota.drive!, request);
        data = objects.read(v);
      }
      if (data.length !== v.bytes || content(data).sha256 !== v.sha256) throw Error("wrong bytes");
    }
    return all.length;
  }
  nextPage(now: number) {
    return this.cleaning.step(this.store, this.uploads, this.bucket, this.quota.drive!, now, this.pressure);
  }
  packed() {
    return Number(this.ctx.storage.sql.exec("SELECT count(*) n FROM versions WHERE typeof(data)='text'").one().n);
  }
  async night(now: number) {
    while ((await this.nextPage(now)) === null) {
      // The next alarm would resume at the saved cursor.
    }
  }
  async fireAlarm(now: number) {
    await this.ctx.storage.deleteAlarm();
    await this.runAlarm(now);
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
  seed(count: number, distinct = false) {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const encode = new TextEncoder();
    const initial = encode.encode("initial\n");
    const first = content(initial);
    this.ctx.storage.transactionSync(() => {
      for (let n = 1; n <= count; n++) {
        const bytes = distinct ? encode.encode("initial " + n + "\n") : initial;
        const digest = distinct ? content(bytes) : first;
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
        sql.exec("INSERT INTO files(file,k,path,seq,deleted_at,bulk) VALUES(?,?,?,?,NULL,0)", file, path.toLowerCase(), path, n);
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
  private snapshotAccount?: unknown;
  snapshot(restore: boolean) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      if (!restore) this.snapshotAccount = this.ctx.storage.kv.get("account");
      else this.ctx.storage.kv.put("account", this.snapshotAccount);
      for (const table of ["versions", "files", "receipts", "state", "uploads", "unused"]) {
        if (!restore) {
          sql.exec("CREATE TABLE IF NOT EXISTS previous_" + table + " AS SELECT * FROM " + table + " LIMIT 0");
          sql.exec("DELETE FROM previous_" + table);
          sql.exec("INSERT INTO previous_" + table + " SELECT * FROM " + table);
        } else {
          sql.exec("DELETE FROM " + table);
          sql.exec("INSERT INTO " + table + " SELECT * FROM previous_" + table);
        }
      }
    });
    if (restore) {
      this.quota = new Quota(this.ctx.storage, this.env.ORGANIZATIONS);
      this.reloadUploads();
      this.rotate();
    }
  }
}
