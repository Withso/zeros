import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { DurableObject } from "cloudflare:workers";
import { checkContent, checkPath, pathKey, Refusal } from "@zeros/protocol/drive/names";
import type { Entry, Writer } from "@zeros/protocol/drive/decide";
import { isSaveId, type Operation } from "@zeros/protocol/drive/rules";
import { MoveLimit, Storage, limits, content, type Sweep, type Start } from "./storage";
import { canLabelPerson, desktopTicket, maxTicket, removal, spaceChange, verify, verifyUpgrade, type Ticket } from "./ticket";

import { deletePage, empty } from "./emptying";
import { Cleaning } from "./cleaning";
import { Organization } from "./organization";
import { inline, NeedObject, Objects, type Slice, transfer } from "./objects";
import { Uploads, type Upload } from "./uploads";
import { NeedSpace, Quota } from "./quota";
export { Organization };
interface Env {
  ORGANIZATIONS: DurableObjectNamespace<Organization>;
  ROOMS: DurableObjectNamespace<Room>;
  TICKET_KEY?: string;
  FILES?: R2Bucket;
}
const encoder = new TextEncoder();
const maxFrame = 1000000;
const deny = () => new Response(null, { status: 403 });
function authorize(request: Request, env: Env) {
  const drive = new URL(request.url).pathname.slice(1);
  const ticket = verifyUpgrade(
    env.TICKET_KEY,
    request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? null,
    drive,
    Date.now(),
  );
  if (ticket === "expired") return new Response(null, { status: 401 });
  if (ticket && request.headers.get("Upgrade")?.toLowerCase() === "websocket") return { drive, ticket };
}
export default {
  async fetch(request: Request, env: Env) {
    if (request.method === "POST" && new URL(request.url).pathname === "/empty") return empty(request, env);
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
    if (!request.headers.has("Upgrade")) return transfer(request, env);
    const grant = authorize(request, env);
    if (grant instanceof Response) return grant;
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
const agents = Object.values(AGENT_PROVIDERS);
const minute = 60000;
// The local 1,000-agent run stays below this at normal speed. At ten
// times that rate the senders need to combine work to bound fan-out.
const gatherAt = 6000;
type Fields = Record<string, unknown>;
function optional(value: unknown) {
  return value == null ? undefined : str(value);
}
function inlineBody(data: Uint8Array) {
  try {
    return { text: new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(data) };
  } catch {
    let binary = "";
    for (let i = 0; i < data.length; i += 8192) binary += String.fromCharCode(...data.subarray(i, i + 8192));
    return { base64: btoa(binary) };
  }
}

function body({ text, base64 }: Fields) {
  if (base64 !== undefined && text === undefined) {
    if (typeof base64 !== "string" || base64.length > 4 * Math.ceil(inline / 3)) throw Error("invalid");
    try {
      return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    } catch {
      throw Error("invalid");
    }
  }
  if (typeof text !== "string") throw Error("invalid");
  return encoder.encode(text);
}
function refused(code: string) {
  return { result: "refused", code };
}

export class Room extends DurableObject<Env> {
  protected store!: Storage;
  protected quota!: Quota;
  protected uploads!: Uploads;
  protected cleaning!: Cleaning;
  protected get bucket() {
    return this.env.FILES;
  }
  protected get pressure() {
    return this.ctx.storage.sql.databaseSize > 5_000_000_000;
  }

  private closed?: { org: string; late?: string; checkAt?: number };
  isClosed(org?: string) {
    return !!this.closed && (!org || this.closed.org === org);
  }
  async seal(org: string) {
    if (this.closed) return this.isClosed(org);
    const state = this.ctx.storage.kv.get<{ account: { org: string } }>("account");
    if (state && state.account.org !== org) return false;
    this.closed = { org };
    this.ctx.storage.kv.put("closed", this.closed);
    clearTimeout(this.wake);
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "removed");
    await this.ctx.storage.sync();
    this.ctx.abort("Drive permanently closed");
    return true;
  }
  async wipe(drive: string) {
    if (!this.closed) throw Error("Drive open");
    const storage = this.ctx.storage;
    // A pack, merge or upload can still reach R2 after the last LIST.
    const checkAt = this.closed.checkAt ?? Date.now() + 86400000;
    this.closed = { org: this.closed.org, late: drive, checkAt };
    // Keep both writes in the same storage turn. Never yield between
    // removing all SQLite pages and restoring the permanent fence.
    const wiped = storage.deleteAll();
    storage.kv.put("closed", this.closed);
    await Promise.all([wiped, storage.setAlarm(checkAt)]);
  }
  protected wake?: ReturnType<typeof setTimeout>;
  private total = 0;
  private fetching = 0;
  private since = 0;
  private cleanupAt = Infinity;
  private objects = { at: Infinity, delay: 0, pressureAt: 0 };
  private page: Sweep | null | undefined;
  private aliases?: [string, string];
  private receipts: string | null = "";
  private cleanupNext = Infinity;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.closed = ctx.storage.kv.get<typeof this.closed>("closed");
    if (this.closed) {
      for (const ws of ctx.getWebSockets()) ws.close(4003, "removed");
      return;
    }
    this.store = new Storage(ctx.storage.sql);
    this.quota = new Quota(ctx.storage, env.ORGANIZATIONS);
    this.cleaning = new Cleaning(ctx.storage);
    this.objects = ctx.storage.kv.get<typeof this.objects>("objects") ?? this.objects;
    this.uploads = new Uploads(ctx.storage.sql, this.quota);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      const state = await ctx.storage.get<{
        at: number;
        page: Sweep | null | undefined;
        receipts: string | null;
        aliases?: [string, string];
        next: number;
      }>("cleanup");
      if (state) {
        this.cleanupAt = state.at;
        this.page = state.page;
        this.receipts = state.receipts;
        this.aliases = state.aliases;
        this.cleanupNext = state.next;
      }
    });
  }
  // Only the front Worker can call these methods. It checks the ticket,
  // while this room owns revocation and the set of readable versions.
  download(ticket: Ticket, id: string) {
    if (this.revoked(ticket) || ticket.expires <= Date.now()) return;
    const v = this.store.version(id);
    if (v && v.bytes > inline) return { sha256: v.sha256, bytes: v.bytes };
  }
  locateTexts(ticket: Ticket, ids: string[]) {
    if (this.revoked(ticket) || ticket.expires <= Date.now()) return;
    const slices: Slice[] = [];
    for (const id of ids) {
      const slice = this.store.locate(id);
      if (!slice) return;
      slices.push(slice);
    }
    return slices;
  }
  private permitted(ticket: Ticket, id: string) {
    if (this.revoked(ticket) || ticket.expires <= Date.now()) return;
    const u = this.uploads.get(ticket, id);
    if (
      u &&
      !this.revoked({ ...ticket, revision: u.revision }) &&
      !(ticket.organization && !ticket.person && pathKey(u.op.path) === "agents.md")
    )
      return u;
  }
  async claim(ticket: Ticket, id: string) {
    const u = this.permitted(ticket, id);
    if (!u) return;
    const grant = await this.uploads.claim(u);
    return this.permitted(ticket, id) === u ? grant : undefined;
  }
  release(attempt: string, sha: string) {
    if (this.closed) return;
    this.uploads.release(attempt, sha);
  }
  async finish(ticket: Ticket, id: string, attempt: string) {
    const u = this.permitted(ticket, id);
    if (!u || !this.uploads.current(u, attempt)) return;
    const { answers } = await this.batch({ ...ticket, drive: u.op.drive }, [{}], false, undefined, u, attempt);
    return answers[0];
  }
  // Rotate before reopening admission, even when the old counter still looks valid.
  resetAfterRestore() {
    if (this.closed) return;
    this.cleaning.reset();
    this.objects = { at: Infinity, delay: 0, pressureAt: 0 };
    this.ctx.storage.kv.delete("objects");
    this.page = undefined;
    this.aliases = undefined;
    this.receipts = "";
    this.cleanupNext = Infinity;
    this.plan(Date.now() + 86400000);
    this.ctx.waitUntil(this.schedule());
    this.uploads.expire(Infinity);
    this.pages.clear();
    this.store.rotate();
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, "compare");
  }
  revoke(machine: string, revision: number) {
    if (this.closed) return;
    const key = "revoked:" + machine;
    const prior = this.ctx.storage.kv.get<number>(key) ?? 0;
    if (revision > prior) this.ctx.storage.kv.put(key, revision);
    for (const ws of this.ctx.getWebSockets(machine)) if (session(ws).revision <= revision) ws.close(4003, "removed");
  }
  forget(org: string) {
    if (this.closed) return;
    if (!this.quota.forget(org)) return;
    this.uploads.expire(Infinity);
    for (const ws of this.ctx.getWebSockets()) ws.close(4003, "removed");
  }
  async space(org: string, revision: number, binned: boolean) {
    if (this.closed) return true;
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.quota.fence(org, revision)) return true;
      this.uploads.expire(Infinity);
      for (const ws of this.ctx.getWebSockets()) ws.close(4003, "removed");
      try {
        return await this.quota.transition(this.store, binned);
      } catch {
        return false;
      }
    });
  }
  private revoked(ticket: Ticket) {
    if (this.closed) return true;
    if (this.quota.denied(ticket.revision)) return true;
    return ticket.revision <= (this.ctx.storage.kv.get<number>("revoked:" + ticket.machine) ?? 0);
  }
  protected writeTime(now: number) {
    return now;
  }
  async fetch(request: Request) {
    const auth = authorize(request, this.env);
    if (auth instanceof Response) return auth;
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
    if (this.closed) return;
    let at = Math.min(this.quota.next, this.cleanupAt, this.objects.at, this.uploads.next);
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === 1) at = Math.min(at, session(ws).expires);
    const current = await this.ctx.storage.getAlarm();
    if (at === Infinity) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (at !== current) await this.ctx.storage.setAlarm(at);
  }
  private plan(at: number) {
    this.cleanupAt = at;
    this.ctx.storage.kv.put("cleanup", {
      at,
      page: this.page,
      aliases: this.aliases,
      receipts: this.receipts,
      next: this.cleanupNext,
    });
  }
  async alarm() {
    return this.runAlarm(Date.now());
  }
  protected async runAlarm(now: number) {
    if (this.closed) {
      const { late, checkAt, org } = this.closed;
      if (!late || !checkAt) return;
      const storage = this.ctx.storage;
      if (checkAt > now) return storage.setAlarm(checkAt);
      await storage.setAlarm(now + 86400000);
      if (this.bucket && (await deletePage(this.bucket, late))) {
        this.closed = { org };
        storage.kv.put("closed", this.closed);
        await storage.deleteAlarm();
      }
      return;
    }
    for (const ws of this.ctx.getWebSockets()) if (session(ws).expires <= now) ws.close(4003, "expired");
    if (this.uploads.next <= now) {
      this.uploads.expire(now);
      this.quota.release(now);
    }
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
          const aliases = this.store.collectRenames(now, this.aliases);
          this.aliases = aliases.cursor;
          this.cleanupNext = Math.min(this.cleanupNext, aliases.next);
          if (this.aliases) return this.plan(now + 100);
          this.page = undefined;
          this.receipts = "";
          const next = Math.max(now + 86400000, this.cleanupNext);
          this.cleanupNext = Infinity;
          if (next === Infinity) {
            this.cleanupAt = Infinity;
            this.ctx.storage.kv.delete("cleanup");
          } else this.plan(next);
          if (this.bucket && this.quota.drive && !this.objects.delay) {
            this.objects.at = now;
            this.ctx.storage.kv.put("objects", this.objects);
          }
        } else this.plan(now + 100);
      });
    }
    // Bucket outages must never pause local expiry, billing or compaction.
    if (this.objects.at <= now) {
      const job = this.objects;
      job.at = Infinity;
      if (this.bucket && this.quota.drive) {
        try {
          const pressure = this.pressure;
          if (pressure) job.pressureAt = now + 6 * 3600000;
          const next = await this.cleaning.step(this.store, this.uploads, this.bucket, this.quota.drive, now, pressure);
          if (next === null) job.at = now + 100;
          else if (next < this.cleanupAt) this.plan(next);
          job.delay = 0;
        } catch {
          if (!job.delay) console.warn("Drive object cleanup failed. Retrying with backoff.");
          job.delay = Math.min(3600000, Math.max(60000, job.delay * 2));
          job.at = now + job.delay;
        }
      }
      this.ctx.storage.kv.put("objects", job);
    }
    await this.schedule();
  }
  async webSocketClose(ws: WebSocket) {
    if (this.closed) return;
    ws.close();
    await this.schedule();
  }
  async webSocketError(ws: WebSocket) {
    if (this.closed) return;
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
  private cachedRevision = 0;
  private lastList?: { key: string; message: string };
  private checkFrames() {
    if (this.cachedRevision !== this.store.listRevision) {
      this.pages.clear();
      this.lastList = undefined;
      this.cachedRevision = this.store.listRevision;
    }
  }
  private pageOf(rows: (Entry & { packed?: true })[]) {
    const files = [];
    let size = 1000;
    for (const row of rows) {
      const payload =
        !row.packed && row.deleted_at === null && row.bytes <= inline ? inlineBody(this.store.read(row.id)) : undefined;
      const file = { ...row, ...payload };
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
    this.checkFrames();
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
  private apply(
    s: Ticket & { drive: string },
    input: Fields,
    now: number,
    bulk: boolean,
    objects: Objects | undefined,
    start?: Fields | null,
  ) {
    if (!s.write) return refused("rights");
    const saveId = str(input.saveId),
      operation = input.operation;
    if (operation === "rename") {
      if (this.uploads.has(saveId)) return refused("reused");
      const path = checkPath(str(input.path, 1024)),
        name = str(input.name, 255);
      if (s.organization && !path.includes("/") && pathKey(name) === "agents.md") return refused("rights");
      return this.store.rename(s.drive, saveId, path, name, input.folder === true ? null : str(input.fileId), now);
    }
    const writer: Writer = {
      who: canLabelPerson(s) && input.person === true ? "person" : "agent",
      person: s.account ?? null,
      author: agents.find((agent) => agent.name === input.author && (agent.cloud || desktopTicket(s)))?.name,
      machineId: s.machine,
      chatId: optional(input.chatId),
      workspaceId: optional(input.workspaceId),
    };
    const common = { drive: s.drive, writer, saveId };
    let op: Operation;
    let bytes: Uint8Array = new Uint8Array();
    let base: Start | undefined;
    if (operation === "save" || operation === "add") {
      const path = checkPath(str(input.path, 1024));
      if (s.organization && !s.person && pathKey(path) === "agents.md") return refused("rights");
      const upload = operation === "save" && input.text === undefined && input.base64 === undefined && !!this.env.FILES;
      let info;
      if (upload) {
        const size = number(input.bytes),
          sha256 = str(input.sha256);
        if (size <= inline || !/^[0-9a-f]{64}$/.test(sha256)) return refused("invalid");
        info = { sha256, bytes: size };
      } else {
        bytes = body(input);
        if (bytes.length > inline) return refused("large");
        info = content(bytes);
        if (info.sha256 !== input.sha256) return refused("hash");
      }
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
            const original = body(start);
            if (original.length > inline) return refused("base");
            if (upload) checkContent(original);
            const digest = content(original);
            const [file, seq] = id.split(":");
            const current = this.store.head(file);
            const change = Number(seq);
            if (
              digest.sha256 !== start.sha256 ||
              !current ||
              !Number.isSafeInteger(change) ||
              change < 1 ||
              id !== file + ":" + change + ":" + digest.sha256 ||
              (pathKey(path) !== pathKey(current.path) && !this.store.renamed(file, pathKey(path), change))
            )
              return refused("base");
            base = { version: { ...current, id, change, kind: "saved", ...digest }, data: original };
          }
        }
        if (upload) return this.uploads.ask(this.store, this.cleaning, op, s, now, base);
      }
    } else if (operation === "delete") {
      const groupId = optional(input.groupId);
      if ((groupId && !isSaveId(groupId)) || (!groupId && input.groupFolder != null)) return refused("invalid");
      const groupFolder = input.groupFolder == null ? undefined : checkPath(str(input.groupFolder, 1024));
      op = { ...common, operation, file: str(input.fileId), base: str(input.base), groupId, groupFolder };
    } else if (operation === "restore") {
      const id = str(input.versionId);
      if (input.groupId != null) {
        // Retry this check after any asynchronous quota reservation.
        const current = this.store.head(id.split(":")[0]);
        if (
          !current ||
          current.id !== id ||
          current.deleted_at === null ||
          (current.groupId ?? current.save_id) !== input.groupId
        )
          return { result: "kept" };
      }
      op = { ...common, operation, id };
    } else return refused("invalid");
    if (s.organization && !s.person && !("path" in op)) {
      const path = this.store.head(
        op.operation === "delete" ? op.file : (this.store.version(op.id)?.file_id ?? ""),
      )?.path;
      if (path && pathKey(path) === "agents.md") return refused("rights");
    }
    if (this.uploads.has(saveId)) return refused("reused");
    return this.publish(op, bytes, now, bulk, objects, base);
  }
  private publish(
    op: Operation,
    bytes: Uint8Array,
    now: number,
    bulk: boolean,
    objects?: Objects,
    base?: Start,
    upload?: Upload,
  ) {
    const answer = this.store.apply(op, bytes, now, base, bulk, this.quota, objects, upload?.held);
    if (upload) {
      this.uploads.remove(upload);
      this.quota.changed(now);
    }
    if (answer.result === "refused") return refused(answer.code);
    return { result: answer.result, newest: answer.newest, saved: answer.saved?.id ?? null };
  }
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (this.closed) return;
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
        send(ws, "welcome", {
          counter: this.store.counter,
          sign: this.store.sign,
          compare,
          limits: this.env.FILES ? limits : { ...limits, bytes: inline, textBytes: inline },
        });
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
      if (msg.type === "list" || msg.type === "history" || msg.type === "contributors" || msg.type === "read") {
        if (s.queries >= 1200) return send(ws, "slow", { retryMs: s.window + minute - now });
        s.queries++;
        ws.serializeAttachment(s);
      }
      if (msg.type === "list") {
        const after = number(msg.after ?? 0),
          bin = msg.bin === true;
        this.checkFrames();
        const { sign, counter, forgotten } = this.store;
        const key = [sign, counter, forgotten, bin, after].join(":");
        if (this.lastList?.key !== key) {
          const files = this.pageOf(this.store.list(bin, after));
          const message = JSON.stringify({ v: 1, type: "list", files, counter, next: files.at(-1)?.change ?? null });
          this.lastList = { key, message };
        }
        return ws.send(this.lastList.message);
      }
      if (msg.type === "history") {
        const versions = this.store.history(str(msg.fileId), number(msg.before ?? Number.MAX_SAFE_INTEGER));
        return send(ws, "history", { versions, next: versions.at(-1)?.number ?? null });
      }
      if (msg.type === "contributors") {
        const pieces = this.store.contributors(str(msg.versionId), number(msg.before ?? Number.MAX_SAFE_INTEGER));
        return send(ws, "contributors", { pieces, next: pieces.at(-1)?.change ?? null });
      }
      if (msg.type === "read") {
        const version = msg.path
          ? this.store.fileAt(pathKey(str(msg.path, 1024)))
          : this.store.version(str(msg.versionId));
        if (!version) return send(ws, "error", { code: "gone" });
        if (version.bytes > inline) return send(ws, "read", { version });
        try {
          return send(ws, "read", { version, ...inlineBody(this.store.read(version.id)) });
        } catch (e) {
          if (e instanceof NeedObject && e.packed) return send(ws, "read", { version, packed: true });
          return send(ws, "error", { code: "unavailable" });
        }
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
      const undo = msg.type === "undoDelete";
      if (!undo && msg.type !== "save" && msg.type !== "start") return send(ws, "error", { code: "invalid" });
      let entries = msg.entries;
      let deleted: Entry[] = [];
      if (undo) {
        if (!s.write) return send(ws, "error", { code: "rights" });
        const groupId = str(msg.groupId);
        if (!isSaveId(groupId)) return send(ws, "error", { code: "invalid" });
        deleted = this.store.deleted(groupId, 129);
        entries = deleted.slice(0, 128).map((file) => ({
          operation: "restore",
          versionId: file.id,
          groupId,
          saveId: crypto.randomUUID(),
          person: msg.person,
        }));
      }
      if (!Array.isArray(entries) || (!undo && !entries.length) || entries.length > 256)
        return send(ws, "error", { code: "size" });
      if (now - this.since >= minute) {
        this.since = now;
        this.total = 0;
      }
      const cost = Math.max(1, entries.length);
      if (s.count + cost > 1200) return send(ws, "slow", { retryMs: s.window + minute - now });
      s.count += cost;
      this.total += entries.length;
      ws.serializeAttachment(s);
      const { answers, retryMs } = await this.batch(s, entries, msg.type === "start", ws);
      if (retryMs) return send(ws, "slow", { retryMs });
      const gatherMs = this.total > gatherAt ? 10000 : 1000;
      if (ws.readyState !== 1 || s.expires <= Date.now() || this.revoked(s)) return;
      if (undo) {
        let count = 0,
          code: string | undefined;
        const beside: string[] = [];
        for (const [i, a] of answers.entries()) {
          if (a.result === "refused") code ??= a.code;
          if (a.result !== "saved" || !a.newest) continue;
          count++;
          if (a.newest.path !== deleted[i].path) beside.push(a.newest.path);
        }
        return send(ws, "undoDelete", {
          count,
          beside,
          code,
          more: !code && deleted.length > entries.length,
          counter: this.store.counter,
        });
      }
      send(ws, "answers", { answers, counter: this.store.counter, gatherMs });
    } catch {
      send(ws, "error", { code: "invalid" });
    }
  }
  protected async fetchObject(objects: Objects, drive: string, request: NeedObject) {
    // A merge may retain several one-megabyte inputs until publication.
    if (!this.bucket || this.fetching >= 6) throw Error("retry");
    if (request.output && !this.cleaning.use(request.info.sha256)) throw Error("retry");
    this.fetching++;
    try {
      await objects.fetch(this.bucket, drive, request);
    } finally {
      this.fetching--;
    }
  }
  private async batch(
    s: Ticket & { drive: string },
    entries: Fields[],
    starting: boolean,
    ws?: WebSocket,
    upload?: Upload,
    attempt?: string,
  ) {
    let now = Date.now();
    const counter = this.store.counter;
    const answers: { result: string; code?: string; newest?: Entry | null }[] = [];
    const bulk = entries.filter((item) => item?.operation === "delete").length > 20;
    this.quota.start(this.store);
    const previousAlarm = Math.min(this.quota.next, this.uploads.next);
    let external: { index: number; objects: Objects } | undefined;
    let retryMs: number | undefined;
    while (!retryMs && answers.length < entries.length) {
      let more: NeedSpace | NeedObject | undefined;
      try {
        this.ctx.storage.transactionSync(() => {
          while (answers.length < entries.length) {
            const item = entries[answers.length];
            try {
              const objects = external?.index === answers.length ? external.objects : undefined;
              answers.push(
                upload
                  ? this.publish(upload.op, new Uint8Array(), this.writeTime(now), false, objects, upload.start, upload)
                  : this.apply(
                      s,
                      item,
                      this.writeTime(now),
                      bulk,
                      objects,
                      starting ? ((item.start as Fields) ?? null) : undefined,
                    ),
              );
            } catch (e) {
              if (e instanceof MoveLimit) {
                // Commit earlier entries and their receipts together. Retrying
                // the original batch can then safely replay that prefix.
                retryMs = e.retryMs;
                break;
              }
              if (e instanceof NeedSpace || e instanceof NeedObject) {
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
        throw Error("rollback");
      }
      if (more) {
        const request = more;
        if (request instanceof NeedObject) {
          if (this.store.counter !== counter) this.notify();
          if (external?.index !== answers.length) external = { index: answers.length, objects: new Objects() };
          try {
            await this.fetchObject(external.objects, s.drive, request);
          } catch {
            answers.push(refused("unavailable"));
          }
        } else
          await this.ctx.blockConcurrencyWhile(async () => {
            try {
              if (entries[answers.length]?.bytes !== undefined) {
                // Even a lost reservation response needs an alarm to return space.
                this.quota.changed(now);
                await this.schedule();
              }
              await this.quota.reserve(request);
            } catch {
              answers.push(refused("unavailable"));
            }
          });
        now = Date.now();
        // Any prefix already committed still needs fan-out and maintenance,
        // even if this writer disconnected during the reservation.
        if (
          (ws && ws.readyState !== 1) ||
          s.expires <= Date.now() ||
          this.revoked(s) ||
          (upload && (this.permitted(s, upload.token) !== upload || !this.uploads.current(upload, attempt!)))
        )
          break;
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
    if (previousAlarm !== Math.min(this.quota.next, this.uploads.next)) await this.schedule();
    if (this.store.counter !== counter) this.notify();
    if (this.page !== undefined || this.receipts !== "") this.cleanupNext = Math.min(this.cleanupNext, now + 86400001);
    const due = this.bucket && this.pressure ? Math.max(now + 60000, this.objects.pressureAt) : now + 86400001;
    if (this.cleanupAt > due) {
      this.plan(due);
      await this.schedule();
    }
    return { answers, retryMs };
  }
}
