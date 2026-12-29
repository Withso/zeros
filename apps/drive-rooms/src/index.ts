import { DurableObject } from "cloudflare:workers";
import { checkPath, pathKey, Refusal } from "@zeros/protocol/drive/names";
import type { Entry, Writer } from "@zeros/protocol/drive/decide";
import type { Operation } from "@zeros/protocol/drive/rules";
import { Storage, limits, content, type Sweep, type Start } from "./storage";
import { maxTicket, removal, spaceChange, verify, type Ticket } from "./ticket";

import { Organization } from "./organization";
import { NeedSpace, Quota } from "./quota";
export { Organization };
interface Env {
  ORGANIZATIONS: DurableObjectNamespace<Organization>;
  ROOMS: DurableObjectNamespace<Room>;
  TICKET_KEY?: string;
}
const encoder = new TextEncoder();
const maxFrame = 1000000;
const deny = () => new Response(null, { status: 403 });
function authorize(request: Request, env: Env) {
  const drive = new URL(request.url).pathname.slice(1);
  const ticket = verify(
    env.TICKET_KEY,
    request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
    drive,
    Date.now(),
  );
  if (ticket && request.headers.get("Upgrade")?.toLowerCase() === "websocket") return { drive, ticket };
}
export default {
  async fetch(request: Request, env: Env) {
    if (request.method === "POST" && new URL(request.url).pathname === "/space") {
      const r = spaceChange(
        env.TICKET_KEY,
        request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
        Date.now(),
      );
      if (!r) return deny();
      const ok = await env.ROOMS.getByName(r.drive).space(r.org, r.revision, r.binned);
      return new Response(null, { status: ok ? 204 : 409 });
    }
    if (request.method === "POST" && new URL(request.url).pathname === "/revoke") {
      const r = removal(
        env.TICKET_KEY,
        request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
        Date.now(),
      );
      if (!r) return deny();
      await env.ROOMS.getByName(r.drive).revoke(r.machine, r.revision);
      return new Response(null, { status: 204 });
    }
    const grant = authorize(request, env);
    if (!grant) return deny();
    return env.ROOMS.getByName(grant.drive).fetch(request);
  },
};
type Session = Ticket & {
  drive: string;
  cursor: number;
  sent?: number;
  ready: boolean;
  window: number;
  count: number;
  queries: number;
};
function session(ws: WebSocket) {
  return ws.deserializeAttachment() as Session;
}
function send(ws: WebSocket, type: string, fields: object = {}) {
  const message = JSON.stringify({ v: 1, type, ...fields });
  if (encoder.encode(message).length > maxFrame) throw Error("frame");
  ws.send(message);
}
function str(value: unknown, max = 128) {
  if (typeof value !== "string" || !value || value.length > max) throw Error("invalid");
  return value;
}
function number(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw Error("invalid");
  return value;
}
const minute = 60000;
// The local 1,000-agent run stays below this at normal speed. At ten
// times that rate the senders need to combine work to bound fan-out.
const gatherAt = 6000;
type Fields = Record<string, unknown>;
function optional(value: unknown) {
  return value == null ? undefined : str(value);
}
function body(text: unknown) {
  if (typeof text !== "string") throw Error("invalid");
  return encoder.encode(text);
}
function refused(code: string) {
  return { result: "refused", code };
}

export class Room extends DurableObject<Env> {
  protected store: Storage;
  protected quota: Quota;
  protected wake?: ReturnType<typeof setTimeout>;
  private total = 0;
  private since = 0;
  private cleanupAt = Infinity;
  private page: Sweep | null | undefined;
  private receipts: string | null = "";
  private cleanupNext = Infinity;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Storage(ctx.storage.sql);
    this.quota = new Quota(ctx.storage, env.ORGANIZATIONS);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<{
        at: number;
        page: Sweep | null | undefined;
        receipts: string | null;
        next: number;
      }>("cleanup");
      if (state) {
        this.cleanupAt = state.at;
        this.page = state.page;
        this.receipts = state.receipts;
        this.cleanupNext = state.next;
      }
    });
  }
  // Only a trusted binding can call these. The public Worker forwards
  // WebSocket upgrades and separately signed removal instructions. Restore orchestration must rotate the
  // sign before reopening admission, even if the counter still looks valid.
  resetAfterRestore() {
    this.pages.clear();
    this.store.rotate();
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, "compare");
  }
  revoke(machine: string, revision: number) {
    const key = "revoked:" + machine;
    const prior = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (revision > prior) this.ctx.storage.kv.put(key, revision);
    for (const ws of this.ctx.getWebSockets(machine)) if (session(ws).revision <= revision) ws.close(4003, "removed");
  }
  forget(org: string) {
    if (this.quota.forget(org)) for (const ws of this.ctx.getWebSockets()) ws.close(4003, "removed");
  }
  async space(org: string, revision: number, binned: boolean) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.quota.fence(org, revision)) return true;
      for (const ws of this.ctx.getWebSockets()) ws.close(4003, "removed");
      try {
        return await this.quota.transition(this.store, binned);
      } catch {
        return false;
      }
    });
  }
  private revoked(ticket: Ticket) {
    if (this.quota.denied(ticket.revision)) return true;
    return ticket.revision <= (this.ctx.storage.kv.get<number>("revoked:" + ticket.machine) ?? 0);
  }
  protected writeTime(now: number) {
    return now;
  }
  async fetch(request: Request) {
    const auth = authorize(request, this.env);
    if (!auth || !this.env.ROOMS.idFromName(auth.drive).equals(this.ctx.id)) return deny();
    const { ticket, drive } = auth;
    if (this.revoked(ticket)) return deny();
    this.quota.open({ ...ticket, drive }, Date.now());
    this.quota.start(this.store);
    let window = Date.now(),
      count = 0,
      queries = 0;
    for (const old of this.ctx.getWebSockets(ticket.machine)) {
      ({ window, count, queries } = session(old));
      old.close(4001, "replaced");
    }
    const [client, ws] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ws, [ticket.machine]);
    ws.serializeAttachment({ ...ticket, drive, cursor: 0, ready: false, window, count, queries } satisfies Session);
    await this.schedule();
    return new Response(null, { status: 101, webSocket: client });
  }
  private async schedule() {
    let at = Math.min(this.quota.next, this.cleanupAt);
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === 1) at = Math.min(at, session(ws).expires);
    const current = await this.ctx.storage.getAlarm();
    if (at === Infinity) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (at !== current) await this.ctx.storage.setAlarm(at);
  }
  private plan(at: number) {
    this.cleanupAt = at;
    this.ctx.storage.kv.put("cleanup", { at, page: this.page, receipts: this.receipts, next: this.cleanupNext });
  }
  async alarm() {
    return this.runAlarm(Date.now());
  }
  protected async runAlarm(now: number) {
    for (const ws of this.ctx.getWebSockets()) if (session(ws).expires <= now) ws.close(4003, "expired");
    if (this.quota.next <= now) await this.ctx.blockConcurrencyWhile(() => this.quota.settle(this.store, now));
    if (this.cleanupAt <= now) {
      const files =
        this.page === null
          ? null
          : await this.ctx.blockConcurrencyWhile(() => this.quota.collect(this.store, now, this.page ?? undefined));
      this.ctx.storage.transactionSync(() => {
        if (files) {
          this.page = files.cursor ?? null;
          this.cleanupNext = Math.min(this.cleanupNext, files.next);
        }
        if (this.receipts !== null) {
          const part = this.store.collectReceipts(now, this.receipts);
          this.receipts = part.offset || null;
          this.cleanupNext = Math.min(this.cleanupNext, part.next);
        }
        if (this.page === null && this.receipts === null) {
          this.page = undefined;
          this.receipts = "";
          // A growing room has an expiry every few milliseconds. Coalesce
          // deadlines to a daily sweep, including saves behind the cursor.
          const next = Math.max(now + 86400000, this.cleanupNext);
          this.cleanupNext = Infinity;
          if (next === Infinity) {
            this.cleanupAt = Infinity;
            this.ctx.storage.kv.delete("cleanup");
          } else this.plan(next);
        } else this.plan(now + 100);
      });
    }
    await this.schedule();
  }
  async webSocketClose(ws: WebSocket) {
    ws.close();
    await this.schedule();
  }
  async webSocketError(ws: WebSocket) {
    ws.close(1011);
    await this.schedule();
  }
  // Peers catching up after got or a restart frequently need the same page.
  // Share at most eight frames per room, independent of the number of peers.
  protected pages = new Map<number, { counter: number; message: string }>();
  private notify() {
    if (this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;

      for (const ws of this.ctx.getWebSockets()) {
        try {
          this.deliver(ws, session(ws));
        } catch {
          ws.close(1011);
        }
      }
    }, 200);
  }
  private pageOf(rows: Entry[]) {
    const files = [];
    let size = 1000;
    for (const row of rows) {
      const text =
        row.deleted_at === null
          ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.store.read(row.id))
          : undefined;
      const file = { ...row, text };
      size += encoder.encode(JSON.stringify(file)).length + 1;
      if (size > maxFrame) break;
      files.push(file);
    }
    return files;
  }
  private deliver(ws: WebSocket, s: Session) {
    if (
      !s.ready ||
      s.sent !== undefined ||
      s.cursor === this.store.counter ||
      s.expires <= Date.now() ||
      ws.readyState !== 1
    )
      return;
    if (s.cursor < this.store.forgotten || s.cursor > this.store.counter) {
      s.ready = false;
      ws.serializeAttachment(s);
      send(ws, "compare", { sign: this.store.sign });
      return;
    }
    let packet = this.pages.get(s.cursor);
    if (!packet) {
      const files = this.pageOf(this.store.changes(s.cursor));
      const counter = files.at(-1)?.change ?? this.store.counter;
      packet = { counter, message: JSON.stringify({ v: 1, type: "changes", files, counter }) };
      if (this.pages.size === 8) this.pages.delete(this.pages.keys().next().value!);
      this.pages.set(s.cursor, packet);
    }
    s.sent = packet.counter;
    ws.serializeAttachment(s);
    ws.send(packet.message);
  }
  private apply(s: Session, input: Fields, now: number, bulk: boolean, start?: Fields | null) {
    if (!s.write) return refused("rights");
    const saveId = str(input.saveId),
      operation = input.operation;
    const writer: Writer = {
      who: s.person && input.person === true ? "person" : "agent",
      author: optional(input.author),
      machineId: s.machine,
      chatId: optional(input.chatId),
      workspaceId: optional(input.workspaceId),
    };
    const common = { drive: s.drive, writer, saveId };
    let op: Operation;
    let bytes: Uint8Array = new Uint8Array();
    let base: Start | undefined;
    if (operation === "save" || operation === "add") {
      bytes = body(input.text);
      if (bytes.length > 65536) return refused("large");
      const path = checkPath(str(input.path, 1024));
      if (s.organization && !s.person && pathKey(path) === "agents.md") return refused("rights");
      const info = content(bytes);
      if (info.sha256 !== input.sha256) return refused("hash");
      if (operation === "add") op = { ...common, operation, path, content: info };
      else {
        const id = input.base === null ? null : str(input.base);
        op = {
          ...common,
          operation,
          path,
          base: id,
          content: info,
          mode: input.explicit === true ? "explicit" : undefined,
        };
        if (id && !this.store.version(id) && !this.store.save(saveId)) {
          if (start === undefined) return { result: "need", id, saveId };
          if (start) {
            const original = body(start.text);
            if (original.length > 65536) return refused("base");
            const digest = content(original);
            const current = this.store.fileAt(pathKey(path));
            if (
              digest.sha256 !== start.sha256 ||
              !current ||
              !id.startsWith(current.file_id + ":") ||
              !id.endsWith(":" + start.sha256)
            )
              return refused("base");
            base = { version: { ...current, id, kind: "saved", ...digest }, data: original };
          }
        }
      }
    } else if (operation === "delete") op = { ...common, operation, file: str(input.fileId), base: str(input.base) };
    else if (operation === "restore") op = { ...common, operation, id: str(input.versionId) };
    else return refused("invalid");
    if (s.organization && !s.person && !("path" in op)) {
      const path = this.store.head(
        op.operation === "delete" ? op.file : (this.store.version(op.id)?.file_id ?? ""),
      )?.path;
      if (path && pathKey(path) === "agents.md") return refused("rights");
    }
    const answer = this.store.apply(op, bytes, now, base, bulk, (delta, create, text) =>
      this.quota.charge(delta, create, text),
    );
    if (answer.result === "refused") return refused(answer.code);
    return { result: answer.result, newest: answer.newest, saved: answer.saved?.id ?? null };
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const now = Date.now(),
      s = session(ws);
    if (ws.readyState !== 1) return;
    if (s.expires <= now) {
      ws.close(4003, "expired");
      return;
    }
    if (typeof raw !== "string" || encoder.encode(raw).length > maxFrame) {
      ws.close(1009);
      return;
    }
    try {
      const msg = JSON.parse(raw) as Fields;
      if (msg.v !== 1) return send(ws, "update");
      if (msg.type === "renew") {
        const ticket = verify(this.env.TICKET_KEY, str(msg.ticket, maxTicket), s.drive, now);
        if (
          !ticket ||
          ticket.machine !== s.machine ||
          ticket.org !== s.org ||
          ticket.revision < s.revision ||
          this.revoked(ticket)
        ) {
          ws.close(4003, "refused");
          return;
        }
        this.quota.open({ ...ticket, drive: s.drive }, now);
        Object.assign(s, ticket);
        ws.serializeAttachment(s);
        await this.schedule();
        return send(ws, "renewed");
      }
      if (msg.type === "hello") {
        if (s.ready) return send(ws, "error", { code: "hello" });
        const cursor = number(msg.counter);
        const compare =
          cursor < this.store.forgotten ||
          cursor > this.store.counter ||
          (msg.sign !== this.store.sign && (cursor !== 0 || msg.sign != null));
        send(ws, "welcome", { counter: this.store.counter, sign: this.store.sign, compare, limits });
        if (!compare) {
          s.ready = true;
          s.cursor = cursor;
          ws.serializeAttachment(s);
          this.deliver(ws, s);
        }
        return;
      }
      if (now - s.window >= minute) {
        s.window = now;
        s.count = 0;
        s.queries = 0;
      }
      if (msg.type === "list" || msg.type === "history" || msg.type === "read") {
        if (s.queries >= 1200) return send(ws, "slow", { retryMs: s.window + minute - now });
        s.queries++;
        ws.serializeAttachment(s);
      }
      if (msg.type === "list") {
        const files = this.pageOf(this.store.list(msg.bin === true, number(msg.after ?? 0)));
        return send(ws, "list", { files, counter: this.store.counter, next: files.at(-1)?.change ?? null });
      }
      if (msg.type === "history") {
        const versions = this.store.history(str(msg.fileId), number(msg.before ?? Number.MAX_SAFE_INTEGER));
        return send(ws, "history", { versions, next: versions.at(-1)?.number ?? null });
      }
      if (msg.type === "read") {
        const version = msg.path
          ? this.store.fileAt(pathKey(str(msg.path, 1024)))
          : this.store.version(str(msg.versionId));
        if (!version) return send(ws, "error", { code: "gone" });
        return send(ws, "read", {
          version,
          text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(this.store.read(version.id)),
        });
      }
      if (!s.ready) return send(ws, "error", { code: "hello" });
      if (msg.type === "got") {
        const counter = number(msg.counter);
        if (s.sent !== counter) return send(ws, "error", { code: "counter" });
        s.cursor = counter;
        delete s.sent;
        ws.serializeAttachment(s);
        this.deliver(ws, s);
        return;
      }
      if (msg.type !== "save" && msg.type !== "start") return send(ws, "error", { code: "invalid" });
      const entries = msg.entries;
      if (!Array.isArray(entries) || !entries.length || entries.length > 256)
        return send(ws, "error", { code: "size" });
      if (now - this.since >= minute) {
        this.since = now;
        this.total = 0;
      }
      if (s.count + entries.length > 1200) return send(ws, "slow", { retryMs: s.window + minute - now });
      s.count += entries.length;
      this.total += entries.length;
      ws.serializeAttachment(s);
      const counter = this.store.counter;
      const answers: unknown[] = [];
      const bulk = entries.filter((item) => item?.operation === "delete").length > 20;
      this.quota.start(this.store);
      const previousAlarm = this.quota.next;
      while (answers.length < entries.length) {
        let more: NeedSpace | undefined;
        try {
          this.ctx.storage.transactionSync(() => {
            while (answers.length < entries.length) {
              const item = entries[answers.length];
              try {
                answers.push(
                  this.apply(
                    s,
                    item,
                    this.writeTime(now),
                    bulk,
                    msg.type === "start" ? (item.start ?? null) : undefined,
                  ),
                );
              } catch (e) {
                if (e instanceof NeedSpace) {
                  more = e;
                  break;
                }
                if (e instanceof Refusal) answers.push(refused(e.code));
                else if (e instanceof TypeError || (e instanceof Error && e.message === "invalid"))
                  answers.push(refused("invalid"));
                else throw e;
              }
            }
            this.store.flush();
            if (this.store.counter !== counter) this.quota.changed(now);
          });
        } catch {
          this.ctx.abort("Room write rolled back");
          return;
        }
        if (more) {
          const request = more;
          await this.ctx.blockConcurrencyWhile(async () => {
            try {
              await this.quota.reserve(request);
            } catch {
              answers.push(refused("unavailable"));
            }
          });
          // Any prefix already committed still needs fan-out and maintenance,
          // even if this writer disconnected during the reservation.
          if (ws.readyState !== 1 || s.expires <= Date.now() || this.revoked(s)) break;
        }
      }
      if (this.quota.returning) {
        // Release shrinkage once for the batch. A missing acknowledgement
        // leaves the dirty alarm in place and the old ceiling invalidated.
        await this.ctx.blockConcurrencyWhile(async () => {
          try {
            await this.quota.settle(this.store, now);
          } catch {
            /* retry on alarm */
          }
        });
      }
      if (previousAlarm !== this.quota.next) await this.schedule();
      const gatherMs = this.total > gatherAt ? 10000 : 1000;
      if (ws.readyState === 1 && s.expires > Date.now() && !this.revoked(s))
        send(ws, "answers", { answers, counter: this.store.counter, gatherMs });
      if (this.store.counter !== counter) this.notify();
      if (this.page !== undefined || this.receipts !== "")
        this.cleanupNext = Math.min(this.cleanupNext, now + 86400001);
      if (this.cleanupAt > now + 86400001) {
        this.plan(now + 86400001);
        await this.schedule();
      }
    } catch {
      send(ws, "error", { code: "invalid" });
    }
  }
}
