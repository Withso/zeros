import { prepare, type Operation } from "@zeros/protocol/drive/rules";
import { Refusal } from "@zeros/protocol/drive/names";
import { canLabelPerson, type Ticket } from "./ticket";
import { limits, type Storage, type Start } from "./storage";
import type { Cleaning } from "./cleaning";
import type { Quota } from "./quota";

type Save = Extract<Operation, { operation: "save" }>;
export interface Upload {
  op: Save;
  start?: Start;
  token: string;
  expires: number;
  held: number;
  revision: number;
}
export class Uploads {
  reads = 0;
  writes = 0;
  private byId = new Map<string, Upload>();
  private active = new Map<string, { token: string; attempt: string; done: Promise<void>; wake: () => void }>();
  private latest = new WeakMap<Upload, string>();
  constructor(
    private sql: SqlStorage,
    private quota: Quota,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY, manifest TEXT, original BLOB) WITHOUT ROWID");
    for (const { manifest, original } of sql.exec<{ manifest: string; original: ArrayBuffer | null }>(
      "SELECT manifest, original FROM uploads",
    )) {
      this.reads++;
      const upload: Upload = JSON.parse(manifest);
      if (upload.start && original) upload.start.data = new Uint8Array(original);
      this.byId.set(upload.op.saveId, upload);
      this.quota.held += upload.held;
    }
  }
  get next() {
    let at = Infinity;
    for (const u of this.byId.values()) at = Math.min(at, u.expires);
    return at;
  }
  uses(sha: string) {
    for (const upload of this.byId.values()) if (upload.op.content.sha256 === sha) return true;
    return false;
  }
  has(id: string) {
    return this.byId.has(id);
  }
  ask(store: Storage, cleaning: Cleaning, op: Save, ticket: Ticket, now: number, start?: Start) {
    const id = op.saveId;
    const p = prepare(store, op, now, limits);
    if ("answer" in p)
      return {
        result: p.answer.result,
        newest: p.answer.newest,
        saved: p.answer.saved?.id ?? null,
      };
    const prior = this.byId.get(id);
    if (prior) {
      if (JSON.stringify(prior.op) !== JSON.stringify(op)) throw new Refusal("reused", "Different upload.");
      if (prior.expires <= now) throw new Refusal("gone", "Expired.");
      return { result: "upload", upload: prior.token };
    }
    if (this.byId.size >= 256) throw new Refusal("full", "Too many uploads.");
    const edit = p.head?.deleted_at === null && p.start && p.start.kind !== "deleted";
    const replaced = edit && p.head?.id === op.base ? p.head.bytes : 0;
    const held = Math.max(0, op.content.bytes - replaced);
    this.quota.check(held, !edit, op.content.bytes <= limits.textBytes);
    if (!cleaning.use(op.content.sha256, now)) return { result: "refused", code: "unavailable" };
    const u: Upload = {
      op,
      start,
      token: crypto.randomUUID(),
      held,
      revision: ticket.revision,
      expires: Math.min(ticket.expires, now + 600000),
    };
    this.writes += this.sql.exec(
      "INSERT INTO uploads VALUES(?,?,?)",
      id,
      JSON.stringify({ ...u, start: start && { version: start.version } }),
      start ? start.data.slice().buffer : null,
    ).rowsWritten;
    this.byId.set(id, u);
    this.quota.held += held;
    this.quota.changed(now);
    return { result: "upload", upload: u.token };
  }
  get(ticket: Ticket, token: string) {
    const u = Array.from(this.byId.values()).find((x) => x.token === token);
    if (
      u &&
      u.expires > Date.now() &&
      ticket.write &&
      ticket.machine === u.op.writer.machineId &&
      (ticket.account ?? null) === (u.op.writer.person ?? null) &&
      ticket.revision >= u.revision &&
      (canLabelPerson(ticket) || u.op.writer.who !== "person")
    )
      return u;
  }
  async claim(u: Upload) {
    const { sha256, bytes } = u.op.content;
    const attempt = crypto.randomUUID();
    const retry = this.latest.has(u);
    this.latest.set(u, attempt);
    const other = this.active.get(sha256);
    if (other && !retry) {
      // A lost Worker may never release its slot. A second machine gives
      // it a short head start before trying the same conditional PUT.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          other.done,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (!this.current(u, attempt)) return;
      if (this.active.get(sha256) !== other) return { sha256, bytes, attempt };
    }
    let wake!: () => void;
    const done = new Promise<void>((resolve) => {
      wake = resolve;
    });
    this.active.set(sha256, { token: u.token, attempt, done, wake });
    return { sha256, bytes, attempt };
  }
  current(u: Upload, attempt: string) {
    // The reservation survives hibernation. Only a known newer try supersedes it.
    const latest = this.latest.get(u);
    return this.byId.get(u.op.saveId) === u && (latest === undefined || latest === attempt);
  }
  release(attempt: string, sha: string) {
    const active = this.active.get(sha);
    if (active?.attempt === attempt) {
      this.active.delete(sha);
      active.wake();
    }
  }
  remove(u: Upload) {
    const id = u.op.saveId;
    if (this.byId.get(id) !== u) return;
    this.byId.delete(id);
    this.writes += this.sql.exec("DELETE FROM uploads WHERE id=?", id).rowsWritten;
    this.quota.held -= u.held;
  }
  expire(now: number) {
    for (const u of this.byId.values())
      if (u.expires <= now) {
        const active = this.active.get(u.op.content.sha256);
        if (active?.token === u.token) this.release(active.attempt, u.op.content.sha256);
        this.remove(u);
      }
  }
}
