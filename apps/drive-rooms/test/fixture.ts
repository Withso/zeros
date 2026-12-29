import { Room as Real } from "../src/index";
import { Storage, content } from "../src/storage";
import { example } from "./examples";
import type { Version } from "@zeros/protocol/drive/decide";
export { default } from "../src/index";

// Only the Miniflare harness bundles this subclass. No network admin route.
export class Room extends Real {
  private writes = 0;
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
      writes: this.writes + this.store.writes,
      size: this.ctx.storage.sql.databaseSize,
      alarm: await this.ctx.storage.getAlarm(),
      timed: !!this.wake,
    };
  }
  trim(bytes: number) {
    this.store.trim(bytes);
  }
  trigger(now: number) {
    return this.runAlarm(now);
  }
  cleanup(now: number) {
    let n = 0;
    do {
      n = this.store.collect(now, n).cursor;
    } while (n);
    do {
      n = this.store.collectReceipts(now, n).offset;
    } while (n);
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
        sql.exec("INSERT INTO versions VALUES(?,?,?,?,?,0)", file, n, 1, JSON.stringify(v), bytes);
        sql.exec("INSERT INTO files VALUES(?,?,?,?,NULL,0)", file, path.toLowerCase(), path, n);
      }
    });
    this.restart();
  }
  audit() {
    const rows = this.ctx.storage.sql.exec("SELECT seq,data,meta FROM versions ORDER BY seq");
    const ids: string[] = [];
    let n = 0;
    for (const row of rows) {
      if (row.seq !== ++n) throw Error("counter gap");
      const v = JSON.parse(String(row.meta)) as Version;
      if (
        (v.number === 1 && v.who === "person") ||
        v.kind === "merged" ||
        (v.kind === "beside" && v.parent_id?.split(":")[0] !== v.file_id)
      )
        continue;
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
