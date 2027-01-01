import { command, type Caller, type DriveArgs } from "./commands";
import { setTimeout as wait } from "node:timers/promises";
import { checkPath, pathKey } from "@zeros/protocol/drive/names";
import { Connection, batch, body, type Answer } from "./connection";
import type { FinderSpace } from "./finder";
export { journalUsage } from "./journal";
export { FinderSpace } from "./finder";
import { Folder } from "./folder";
import { lookMs } from "./directory";
import { Journal, payload, type Head, type Save } from "./journal";

interface Options {
  directory: string;
  origin: string;
  ticket: string;
  folders: {
    drive: string;
    root: string;
    key?: string;
    finder?: FinderSpace;
    shared?: boolean;
    owner?: string;
    active?: () => boolean;
  }[];
  keepOffline?: boolean;
  report?: (drive: string, error: string, retryMs?: number) => void;
}

export type Placement = Options["folders"][number];

export type Rename = { path: string; name: string; saveId: string } & (
  | { folder: true }
  | { folder?: false; fileId: string }
);

const ticketLifetime = 3600000;
const freshTicket = 5 * 60000;

class Replica {
  readonly db: Journal;
  private folders: Folder[] = [];
  private preferred?: Folder;
  private socket?: Connection;
  private ticket: string;
  private sign = "";
  private waiting = new Map<string, number>();
  private caughtUp?: () => void;
  private paused = true;
  private intake = false;
  private stopped = false;
  private closed = false;
  private retry?: NodeJS.Timeout;
  private reconnectMs = 1000;
  private issued = Date.now();
  private refreshMs = 60000;
  private fallback?: NodeJS.Timeout;
  private periodic?: NodeJS.Timeout;
  private looking?: NodeJS.Timeout;
  private gather?: NodeJS.Timeout;
  private split: Head[][] = [];
  private failedReads = new Map<string, { timer?: NodeJS.Timeout; delay: number }>();
  // Issuance grants one hour. A resumed or copied grant may have less
  // time left, in which case the room ends it with 401 or 4003.
  private deadline = performance.now() + ticketLifetime;
  private expiry?: NodeJS.Timeout;
  private expired = false;
  private work = Promise.resolve();
  private pumping = false;
  private sending = false;
  private downloading = false;
  private downloads = new Map<string, Head>();
  private readers = new Map<string, Set<string>>();
  private uploads = new Set<string>();
  private transferring = Promise.resolve();
  private brake = 0;
  private failures = new Map<string, { until: number; delay: number }>();
  private full = false;
  openingKnown = false;
  private resumed = false;
  private connecting?: Promise<void>;
  constructor(
    private options: Options,
    readonly drive: string,
    private activity: number[],
  ) {
    if (!/^[\w-]{1,128}$/.test(drive)) throw Error("Invalid Drive");
    this.db = new Journal(options.directory, drive, options.folders.filter((f) => f.drive === drive).length);
    this.ticket = options.ticket;
    this.include(options.folders.filter((x) => x.drive === drive));
  }
  private include(places: Placement[]) {
    const { drive } = this;
    // This hint only chooses whether to restore AGENTS.md locally. The
    // room verifies the signed grant for every write.
    const grant = this.ticket
      ? JSON.parse(Buffer.from(this.ticket.split(".")[0], "base64url").toString())
      : { access: {} };
    const shared = grant.access[drive]?.[2] === true && !grant.person;
    for (const { root, key, finder, active, owner, shared: protectedFiles } of places) {
      const place = key ?? (places.length === 1 ? "0" : root);
      if (this.folders.some((f) => f.place === place)) throw Error("Duplicate Drive folder");
      finder?.load(root, this.db.sizes(place));
      this.folders.push(
        new Folder(place, root, {
          finder,
          drive: owner ?? drive,
          requireEmpty: !!owner,
          db: this.db,
          shared: shared || !!protectedFiles,
          current: (k) => !!this.socket && !this.expired && !this.waiting.has(k),
          active: () => !this.stopped && (!this.expired || !!this.options.keepOffline) && (!active || active()),
          changed: () => this.pump(),
          fallback: () => {
            if (this.fallback) return;
            this.options.report?.(drive, "watch");
            this.fallback = setInterval(() => {
              if (!this.paused)
                void this.serial(async () => {
                  for (const f of this.folders) if (f.degraded) await f.scan();
                }).catch(() => {});
            }, 30000).unref();
          },
          send: (p, k) => {
            this.failures.delete(JSON.stringify([p, k]));
            this.schedule();
          },
          download: (f) => {
            const previous = this.downloads.get(pathKey(f.path));
            if (previous && previous.id !== f.id) this.readers.delete(previous.id);
            const readers = this.readers.get(f.id) ?? new Set<string>();
            readers.add(place);
            this.readers.set(f.id, readers);
            this.downloads.set(pathKey(f.path), f);
            this.pull();
          },
        }),
      );
    }
  }
  async attach(placement: Placement) {
    if (this.stopped || !placement.key) throw Error("Unavailable Drive folder");
    const known = this.folders.find((f) => f.place === placement.key);
    if (known) {
      if (known.root !== placement.root) throw Error("Drive folder moved");
      return;
    }
    this.include([placement]);
    const folder = this.placement(placement.key);
    try {
      await this.serial(() => folder.scan());
      this.pump();
    } catch (error) {
      this.detach(folder.place);
      throw error;
    }
  }
  detach(place: string) {
    const folder = this.folders.find((f) => f.place === place);
    if (!folder) return;
    if (this.preferred === folder) this.preferred = undefined;
    folder.stop();
    this.folders = this.folders.filter((f) => f !== folder);
    for (const readers of this.readers.values()) readers.delete(place);
  }
  private serial(fn: () => Promise<void>) {
    const next = this.work.then(() => (this.stopped ? undefined : fn()));
    this.work = next.catch(() => {
      this.options.report?.(this.drive, "folder");
    });
    return next;
  }
  private placement(place?: string) {
    const folder = place === undefined ? this.folders[0] : this.folders.find((f) => f.place === place);
    if (!folder) throw Error("Unknown Drive folder");
    return folder;
  }
  prioritize(place: string) {
    const folder = this.placement(place);
    this.preferred = folder;
    this.folders = [folder, ...this.folders.filter((f) => f !== folder)];
    this.pump();
  }
  private pump() {
    if (!this.intake || this.stopped || this.pumping) return;
    this.pumping = true;
    void this.serial(async () => {
      try {
        for (let i = 0; i < 32 && this.intake && !this.stopped; i++) {
          const folder = this.folders.find((f) => f.busy);
          if (!folder) break;
          await folder.step(folder === this.preferred);
        }
      } finally {
        this.pumping = false;
        if (this.folders.some((f) => f.busy)) setImmediate(() => this.pump());
      }
    }).catch(() => {});
  }
  private touch(path: string) {
    for (const folder of this.folders) folder.touch(pathKey(path));
  }
  start() {
    if (lookMs && !this.stopped)
      this.looking ??= setInterval(() => {
        for (const folder of this.folders) void folder.look();
      }, lookMs).unref();
    if (this.stopped || this.expired || this.retry || (this.socket && !this.connecting)) return Promise.resolve();
    if (!this.ticket) {
      if (!this.options.keepOffline || !this.db.cursor()) return Promise.resolve();
      return this.scan().then(() => {
        this.intake = true;
        this.openingKnown = true;
        this.pump();
      });
    }
    return (this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    }));
  }
  expire(notify = true) {
    if (this.expired || this.stopped) return;
    this.expired = true;
    this.intake = !!this.options.keepOffline && !!this.db.cursor();
    this.paused = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.expiry);
    this.socket?.close();
    this.pump();
    if (notify) {
      // The monotonic clock may pause during sleep. An old ticket can
      // be refreshed immediately, but a freshly refused one must wait.
      const old = Date.now() - this.issued >= freshTicket || this.remaining() <= ticketLifetime - freshTicket;
      this.options.report?.(this.drive, "expired", old ? 0 : this.refreshMs);
      this.refreshMs = old ? 60000 : Math.min(this.refreshMs * 2, 3600000);
    }
  }
  private remaining() {
    return this.deadline - performance.now();
  }
  private watchExpiry() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.expire(), this.remaining()).unref();
  }
  private async connect() {
    if (this.remaining() <= 0) return this.expire();
    this.openingKnown = false;
    this.paused = true;
    let readyAt: number | undefined;
    const socket = new Connection(
      this.options.origin,
      this.drive,
      this.ticket,
      (msg) => {
        if (socket !== this.socket || this.stopped) return;
        if (msg.type === "compare") {
          socket.close();
          return;
        }
        const moved = this.db.receive(msg.files, { sign: this.sign, counter: msg.counter });
        for (const key of moved) this.touch(key);
        for (const file of msg.files) this.touch(file.path);
        for (const [key, counter] of this.waiting)
          if (counter <= msg.counter) {
            this.waiting.delete(key);
            this.touch(key);
          }
        socket.got(msg.counter);
        this.caughtUp?.();
      },
      (reason) => {
        if (socket !== this.socket) return;
        this.socket = undefined;
        this.caughtUp?.();
        this.paused = true;
        if (this.expired || this.stopped) return;
        if (reason === "expired") {
          this.expire();
          return;
        }
        if (reason !== "offline" && reason !== "unavailable") {
          this.halt();
          this.options.report?.(this.drive, reason);
          return;
        }
        // A network break suspends publication, not the durable intake
        // of changes from a folder we already opened.
        if (!this.stopped && this.db.cursor()) {
          this.intake = true;
          this.pump();
        }
        if (readyAt !== undefined && performance.now() - readyAt >= 60000) this.reconnectMs = 1000;
        const cap = reason === "offline" ? 30000 : 300000;
        const delay =
          this.reconnectMs >= cap
            ? cap * (0.9 + Math.random() / 10)
            : Math.min(cap, this.reconnectMs * (1 + Math.random() / 2));
        this.reconnectMs = Math.min(cap, this.reconnectMs * 2);
        const retry = setTimeout(async () => {
          // A slow initial scan can outlive its socket. Starting before
          // it unwinds would only join the failed connection's promise.
          await this.connecting?.catch(() => {});
          if (this.retry !== retry) return;
          this.retry = undefined;
          void this.start().catch(() => {});
        }, delay).unref();
        this.retry = retry;
      },
    );
    this.socket = socket;
    try {
      await socket.opened;
      this.intake = false;
      await this.work;
      const old = this.db.cursor();
      const welcome = await socket.request("hello", old ?? { counter: 0, sign: "" });
      if (welcome.type !== "welcome") throw Error("Drive unavailable");
      this.watchExpiry();
      this.sign = welcome.sign;
      let target = welcome.counter;
      this.waiting.clear();
      if (welcome.compare) {
        this.db.reset(old && old.sign !== welcome.sign ? welcome.counter : undefined);
        await this.serial(async () => {
          for (const folder of this.folders) await folder.prepare();
        });
        for (const path of ["MEMORY.md", "AGENTS.md"]) {
          const reply = await socket.request("read", { path });
          if (reply.code === "gone") continue;
          if (reply.type !== "read") throw Error("Cannot read Drive");
          const file = { ...reply.version, text: reply.text, base64: reply.base64, packed: reply.packed };
          this.db.receive([file]);
          await this.serial(async () => {
            for (const folder of this.folders) await folder.apply(pathKey(path));
          });
          this.pull();
        }
        this.openingKnown = true;
        let after: number | null = 0;
        do {
          const page = await socket.request("list", { after });
          if (page.type !== "list") throw Error("Drive comparison failed");
          this.db.receive(page.files);
          after = page.next;
        } while (after !== null);
        const cursor = { counter: welcome.counter, sign: this.sign };
        this.db.receive([], cursor);
        const ready = await socket.request("hello", cursor);
        target = ready.counter;
        if (ready.type !== "welcome" || ready.compare) throw Error("Drive changed during comparison");
      }
      if (this.stopped || this.socket !== socket) return;
      if ((this.db.cursor()?.counter ?? 0) < target)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => socket.close(), 30000);
          this.caughtUp = () => {
            if (this.socket === socket && (this.db.cursor()?.counter ?? 0) < target) return;
            clearTimeout(timer);
            this.caughtUp = undefined;
            resolve();
          };
        });
      if (this.stopped || this.socket !== socket) return;
      this.openingKnown = true;
      await this.scan();
      if (this.stopped || this.socket !== socket) return;
      // A VM snapshot can resume twice. Replay the persisted batch before
      // observing divergent edits so both machines use the same save IDs.
      if (!this.resumed && this.db.pending) {
        for (const f of this.folders) await f.cancelMissing();
        if (this.stopped || this.socket !== socket) return;
        this.paused = false;
        void this.send();
      }
      readyAt = performance.now();
      this.resumed = true;
      this.intake = true;
      this.paused = false;
      this.pump();
      this.schedule();
      this.pull();
      clearInterval(this.periodic);
      this.periodic = setInterval(() => {
        if (!this.paused) void this.scan().catch(() => {});
      }, 600000).unref();
    } catch (error) {
      socket.close();
      if (!this.stopped && !this.expired) throw error;
    }
  }
  scan() {
    return this.serial(async () => {
      for (const f of this.folders) await f.scan();
    });
  }
  private schedule() {
    if (this.paused || this.sending || this.stopped || this.gather || this.db.pending <= this.uploads.size) return;
    const now = performance.now();
    while (this.activity.length && this.activity[0] <= now - 60000) this.activity.shift();
    const ms = this.activity.length > 200 || this.brake > now ? 10000 : 1000;
    this.gather = setTimeout(() => {
      this.gather = undefined;
      void this.send();
    }, ms).unref();
  }
  private async send() {
    const socket = this.socket;
    if (this.paused || !socket || this.stopped) return;
    this.sending = true;
    try {
      const now = performance.now();
      const saves = this.db
        .batch()
        .filter(
          (s) =>
            !this.waiting.has(s.k) &&
            !this.uploads.has(s.uuid) &&
            (this.failures.get(JSON.stringify([s.place, s.k]))?.until ?? 0) <= now,
        );
      const entries = batch(this.db, saves);
      if (!entries.length) return;
      this.db.sending(saves.slice(0, entries.length));
      const reply = await socket.request("save", { entries });
      if (reply.type === "slow") {
        this.brake = now + reply.retryMs;
        return;
      }
      if (reply.type !== "answers") throw Error("Save failed");
      if (reply.gatherMs === 10000) this.brake = now + 60000;
      for (const [i, result] of reply.answers.entries()) {
        if (this.stopped || socket !== this.socket) return;
        const s = saves[i];
        let a = result;
        if (a.result === "need") {
          const c = this.db.copy(s.place, s.k);
          const start = c?.id === s.base && c.original ? { ...body(Buffer.from(c.original)), sha256: c.hash } : null;
          a = (await socket.request("start", { entries: [{ ...entries[i], start }] })).answers[0];
          if (a.code === "base" && start)
            a = (await socket.request("start", { entries: [{ ...entries[i], start: null }] })).answers[0];
        }
        if (this.stopped || socket !== this.socket) return;
        if (a.result === "upload") this.upload(socket, s, a.upload!);
        else this.answer(s, a);
      }
    } catch {
      // An ambiguous result leaves the original UUID and payload intact.
      this.brake = performance.now() + 10000;
    } finally {
      this.sending = false;
      this.schedule();
    }
  }
  // Bound large buffers to one per room. A slow PUT must not hold up
  // the socket, including unrelated saves in the same batch.
  private upload(socket: Connection, s: Save, token: string) {
    this.uploads.add(s.uuid);
    this.transferring = this.transferring.then(async () => {
      try {
        if (this.stopped || this.socket !== socket) return;
        const answer = await socket.upload(token, this.db.bytes(s));
        if (!this.stopped && this.socket === socket) this.answer(s, answer);
      } catch {
        this.defer(s, 5000);
      } finally {
        this.uploads.delete(s.uuid);
        this.schedule();
      }
    });
  }
  private defer(s: Save, initial: number) {
    const key = JSON.stringify([s.place, s.k]);
    const delay = Math.min(300000, Math.max(initial, (this.failures.get(key)?.delay ?? 0) * 2));
    this.failures.set(key, { until: performance.now() + delay, delay });
  }
  private answer(s: Save, a: Answer) {
    if (a.result === "refused") {
      const code = a.code ?? "unavailable";
      if (code === "full") {
        if (!this.full) this.options.report?.(this.drive, "full");
        this.full = true;
      } else this.folders.find((f) => f.place === s.place)?.refused.set(s.path, code);
      if (code !== "unavailable") {
        if (this.db.refused(s)) {
          this.failures.delete(JSON.stringify([s.place, s.k]));
          return;
        }
        // The file may have vanished while its sent marker prevented cancellation.
        this.folders.find((f) => f.place === s.place)?.touch(s.k, s.path);
      }
      this.defer(s, code === "full" ? 60000 : code === "unavailable" ? 5000 : 15000);
      return;
    }
    if (!["saved", "same", "kept", "both", "deleted", "merged"].includes(a.result)) return;
    this.activity.push(performance.now());
    this.failures.delete(JSON.stringify([s.place, s.k]));
    if (!this.failures.size) this.full = false;
    this.db.finish(s, a.saved ?? null);
    // A receipt can beat the broadcast. The old list cannot authorize
    // replacing (or removing) bytes we have just sent.
    if (a.newest && a.newest.change > (this.db.cursor()?.counter ?? 0)) this.waiting.set(s.k, a.newest.change);
    else this.touch(s.path);
  }
  private pull() {
    if (
      this.downloading ||
      (!this.downloads.size && !this.split.length) ||
      !this.socket ||
      this.stopped ||
      this.expired
    )
      return;
    this.downloading = true;
    const socket = this.socket;
    setImmediate(async () => {
      const part = this.split.pop();
      const group: Head[] = [];
      let bytes = 0;
      try {
        if (part) group.push(...part.filter((f) => this.db.head(pathKey(f.path))?.id === f.id));
        else
          for (const [key, file] of this.downloads) {
            if (
              group.length &&
              (!file.packed || !group[0].packed || group.length >= 256 || bytes + file.bytes > 2097152)
            )
              break;
            this.downloads.delete(key);
            if (this.db.head(key)?.id !== file.id) {
              this.readers.delete(file.id);
              continue;
            }
            if (this.failedReads.get(file.id)?.timer) continue;
            group.push(file);
            bytes += file.bytes;
          }
        if (!group.length) return;
        const data = await socket.download(group);
        for (const f of group) this.failedReads.delete(f.id);
        await this.serial(async () => {
          for (const [i, file] of group.entries()) {
            const readers = this.readers.get(file.id);
            this.readers.delete(file.id);
            const key = pathKey(file.path);
            if (this.downloads.get(key)?.id === file.id) this.downloads.delete(key);
            if (this.db.head(key)?.id !== file.id) continue;
            for (const f of this.folders) if (readers?.has(f.place)) await f.apply(key, { id: file.id, data: data[i] });
          }
        });
      } catch {
        if (this.stopped || !group.length) return;
        if (group.length > 1) {
          const mid = Math.floor(group.length / 2);
          this.split.push(group.slice(mid), group.slice(0, mid));
        } else {
          const file = group[0],
            key = pathKey(file.path);
          const delay = Math.min(300000, (this.failedReads.get(file.id)?.delay ?? 1000) * 2);
          const timer = setTimeout(() => {
            if (this.stopped || this.db.head(key)?.id !== file.id) {
              this.failedReads.delete(file.id);
              this.readers.delete(file.id);
              return;
            }
            this.failedReads.set(file.id, { delay });
            this.downloads.set(key, file);
            this.pull();
          }, delay).unref();
          this.failedReads.set(file.id, { timer, delay });
        }
      } finally {
        this.downloading = false;
        this.pull();
      }
    });
  }
  // A rename is an online action with its own hourly allowance. Never
  // journal it with folder edits or apply its retry time to the send loop.
  async rename(move: Rename): Promise<Answer> {
    const socket = this.socket;
    if (!socket || this.paused || this.stopped || this.expired) throw Error("Drive unavailable");
    const reply = await socket.request("save", { entries: [{ ...move, operation: "rename" }] });
    if (this.stopped || this.socket !== socket) throw Error("Drive disconnected");
    if (reply.type === "slow") return { result: "refused", code: "slow" };
    if (reply.type !== "answers" || !reply.answers[0]) throw Error("Rename failed");
    return reply.answers[0];
  }
  async command(args: DriveArgs, caller: Caller) {
    if (this.stopped) throw Error("Drive unavailable");
    const folder = this.placement(caller.place);
    return command(
      this.db,
      folder,
      this.paused ? undefined : this.socket,
      args,
      caller,
      (path) => this.fetch(path, folder.place),
      (k) => this.serial(() => folder.apply(k)),
    );
  }
  async ready(place: string, signal: AbortSignal) {
    const folder = this.placement(place);
    this.prioritize(place);
    while (
      !this.stopped &&
      (!this.openingKnown || folder.busy || Array.from(this.readers.values()).some((r) => r.has(place)))
    ) {
      await wait(15, undefined, { signal });
    }
  }
  scanPlace(place: string) {
    const folder = this.placement(place);
    return this.serial(() => folder.scan());
  }
  async drain(signal?: AbortSignal) {
    if (this.stopped || this.expired) return;
    await this.scan();
    while (
      !this.stopped &&
      !this.expired &&
      (this.pumping || this.db.pending || this.folders.some((f) => f.unsettled))
    ) {
      await wait(40, undefined, { signal });
    }
  }
  async fetch(path: string, place?: string) {
    const folder = this.placement(place);
    const k = pathKey(checkPath(path)),
      file = this.db.head(k);
    if (!file || !this.socket || this.stopped) throw Error("File unavailable");
    const data = payload(file) ?? (await this.socket.download([file]))[0];
    await this.serial(async () => {
      if (this.db.head(k)?.id !== file.id) throw Error("File changed");
      await folder.apply(k, { id: file.id, data }, "fetch");
    });
  }
  refused() {
    return this.folders.flatMap((f) => Array.from(f.refused, ([path, reason]) => ({ path, reason })));
  }
  async renew(ticket: string | null) {
    if (!ticket) {
      this.halt();
      return;
    }
    if (this.stopped) return;
    this.ticket = ticket;
    this.issued = Date.now();
    this.deadline = performance.now() + ticketLifetime;
    clearTimeout(this.expiry);
    this.failures.clear();
    if (this.expired) {
      this.expired = false;
      this.socket = undefined;
      this.caughtUp?.();
      await this.connecting?.catch(() => {});
    }
    // Issuance succeeded. A disconnected room keeps its retry schedule
    // and uses this ticket on the next connection.
    const socket = this.socket;
    if (!socket) return this.start().catch(() => {});
    try {
      await socket.renew(ticket);
      if (socket !== this.socket) return;
      this.watchExpiry();
      this.schedule();
    } catch {
      socket.close();
    }
  }
  private halt() {
    this.stopped = true;
    this.socket?.close();
    for (const f of this.folders) f.stop();
    clearInterval(this.periodic);
    clearInterval(this.fallback);
    clearInterval(this.looking);
    clearTimeout(this.gather);
    clearTimeout(this.retry);
    clearTimeout(this.expiry);
    for (const { timer } of this.failedReads.values()) clearTimeout(timer);
    this.failedReads.clear();
  }
  async stop() {
    this.halt();
    await this.connecting?.catch(() => {});
    await this.work;
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }
}

export class DriveMachine {
  private replicas = new Map<string, Replica>();
  constructor(options: Options) {
    const url = new URL(options.origin);
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
      throw Error("Drive requires HTTPS");
    const activity: number[] = [];
    for (const { drive } of options.folders)
      if (!this.replicas.has(drive)) this.replicas.set(drive, new Replica(options, drive, activity));
  }
  private async all(fn: (r: Replica) => Promise<void>) {
    await Promise.all([...this.replicas.values()].map(fn));
  }
  start() {
    return this.all((r) => r.start());
  }
  scan() {
    return this.all((r) => r.scan());
  }
  stop() {
    return this.all((r) => r.stop());
  }
  // Keep collecting local edits while the host refreshes its sign-in.
  // The host already scheduled the retry, so no expiry notification.
  suspend() {
    for (const replica of this.replicas.values()) replica.expire(false);
  }
  renew(ticket: string | null) {
    return this.all((r) => r.renew(ticket));
  }
  ready(drive: string, place: string, signal: AbortSignal) {
    return this.replicas.get(drive)!.ready(place, signal);
  }
  scanPlace(drive: string, place: string) {
    return this.replicas.get(drive)!.scanPlace(place);
  }
  attach(placement: Placement) {
    return this.replicas.get(placement.drive)!.attach(placement);
  }
  detach(drive: string, place: string) {
    this.replicas.get(drive)?.detach(place);
  }
  openingKnown(drive: string) {
    return !!this.replicas.get(drive)?.openingKnown;
  }
  has(drive: string, path: string) {
    return !!this.replicas.get(drive)?.db.head(pathKey(path));
  }
  list(drive: string) {
    return this.replicas.get(drive)!.db.list();
  }
  drain(signal?: AbortSignal) {
    return this.all((r) => r.drain(signal));
  }
  rename(drive: string, move: Rename) {
    return this.replicas.get(drive)!.rename(move);
  }
  async command(drive: string, args: DriveArgs, caller: Caller) {
    return this.replicas.get(drive)!.command(args, caller);
  }
  fetch(drive: string, path: string, place?: string) {
    return this.replicas.get(drive)!.fetch(path, place);
  }
  prioritize(drive: string, place: string) {
    this.replicas.get(drive)!.prioritize(place);
  }
  refused(drive: string) {
    return this.replicas.get(drive)!.refused();
  }
  get pending() {
    return [...this.replicas.values()].reduce((n, r) => n + r.db.pending, 0);
  }
}
