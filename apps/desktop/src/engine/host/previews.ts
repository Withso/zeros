import { connect as connectTo, type Socket } from "node:net";
import { inflateRawSync } from "node:zlib";
import { PREVIEW_LIMITS, type PREVIEW_CUTS, type PreviewAppPart, type PreviewHostPart, type PreviewUnreadable } from "@zeros/protocol/remote-previews";
import { PortListeners, type LoopbackFamily } from "./port-listeners";

/** Why not, in a word: one of the protocol's, or the one with which this computer refuses the device everything. */
export type PreviewWord = (typeof PREVIEW_CUTS)[number] | (string & {});
/** What somebody may do in one workspace, asked again for as long as anything is open. Null: they may. */
export interface PreviewRight { refused(): PreviewWord | null }
/** One app's line to this computer. */
export interface PreviewLine {
  /** Who asks for a page there, before anything is done for them. */
  who(workspaceId: string): { account: string } | { reason: PreviewWord };
  right(workspaceId: string): Promise<PreviewRight | { reason: PreviewWord }>;
  send(part: PreviewHostPart): void;
  /** Whether it takes more now. */
  room(): boolean;
}
export interface PreviewChannel { take(parts: readonly (PreviewAppPart | PreviewUnreadable)[]): void; close(): void }

export const PREVIEW_HOST_LIMITS = Object.freeze({
  /** A page takes six per server and one for each of its live lines. This is for several pages with many. */
  person: 128,
  computer: 512,
  /** All bytes that wait here, for a slow server or a slow line. Each connection alone may have twice its window, so all of them would be four times this. */
  waitingBytes: 32 * 1024 * 1024,
  /** Without a byte for this long, one can make room for another. */
  idleMs: 2_000,
  /** How long a workspace's checkout counts as looked at. Whether the person may is asked for each connection. */
  provenMs: 5_000,
  connectMs: 10_000,
  /** How long a server may take for the rest once both sides are done. */
  lingerMs: 10_000,
});
/** What fits a frame as it is, with everything around it. */
const PIECE = 47 * 1024;
const RETRY_MS = 20;
const NOTHING = Buffer.alloc(0);
const NOBODY = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "ENETUNREACH", "EHOSTUNREACH", "EAFNOSUPPORT"]);
/** The only two addresses that anything here ever connects to. */
const LOOPBACK: Readonly<Record<LoopbackFamily, string>> = { 4: "127.0.0.1", 6: "::1" };

/** `made` gets the socket before it has gone anywhere, since whoever gives this up has to close it. */
const connect = (port: number, family: LoopbackFamily, waitMs: number, made: (socket: Socket) => void) => new Promise<Socket | "closed" | "failed">(resolve => {
  // It reads one chunk ahead and no more, so that what waits here is what was counted.
  const options = { host: LOOPBACK[family], port, family, allowHalfOpen: true, noDelay: true, highWaterMark: 1 };
  const socket = connectTo(options);
  made(socket);
  const done = (result: Socket | "closed" | "failed") => { clearTimeout(timer); socket.removeAllListeners("connect"); if (result !== socket) socket.destroy(); resolve(result); };
  const timer = setTimeout(() => done("failed"), waitMs);
  // From here on an error only comes before its `close`, and never ends the program.
  socket.on("error", (error: NodeJS.ErrnoException) => done(NOBODY.has(error.code ?? "") ? "closed" : "failed"));
  socket.once("close", () => done("failed"));
  socket.once("connect", () => done(socket.remoteAddress === LOOPBACK[family] && socket.remotePort === port ? socket : "failed"));
});

/**
 * Pages of this computer, opened in the apps of the people who may press Run here (remote-previews.ts of the protocol).
 * Each connection goes to a port of this computer's own loopback and to nothing else, and none to Zeros itself. Any other
 * port can be reached, also one that has nothing to do with the workspace: Run takes a full terminal here, and that
 * reaches the same ports. Nothing of a page is kept here or written down.
 */
export class HostPreviews {
  /** Each one until its socket is closed, whatever its app still knows of it. */
  readonly connections = new Set<Connection>();
  private waiting = 0;
  private readonly channels = new Set<Channel>();
  private readonly timer = setInterval(() => this.recheck(), 1_000);

  constructor(readonly ports: Pick<PortListeners, "known" | "look"> = new PortListeners(), readonly limits: { readonly [name in keyof typeof PREVIEW_HOST_LIMITS]: number } = PREVIEW_HOST_LIMITS) { this.timer.unref(); }

  open(line: PreviewLine): PreviewChannel {
    const channel: Channel = new Channel(this, line, () => this.channels.delete(channel));
    this.channels.add(channel);
    return channel;
  }

  /** Ends what its person may no longer open. */
  recheck(): void {
    const answers = new Map<PreviewRight, PreviewWord | null>();
    for (const connection of [...this.connections]) {
      const { right } = connection;
      if (!right) continue;
      if (!answers.has(right)) answers.set(right, refusal(right));
      const refused = answers.get(right);
      if (refused) connection.end(refused);
    }
  }

  close(): void {
    clearInterval(this.timer);
    for (const channel of [...this.channels]) channel.close();
    for (const connection of [...this.connections]) connection.drop();
  }

  /** Bytes that began to wait here, or stopped to. With too many, whoever has the most waiting gives up what most of them wait for. */
  weigh(change: number): void {
    this.waiting += change;
    while (this.waiting > this.limits.waitingBytes) {
      const people = new Map<string, number>();
      for (const { account, waits } of this.connections) people.set(account, (people.get(account) ?? 0) + waits);
      const [most] = [...people].reduce((a, b) => b[1] > a[1] ? b : a);
      [...this.connections].filter(({ account }) => account === most).reduce((a, b) => b.waits > a.waits ? b : a).end("made-room");
    }
  }

  /** Whether this person can have one more, after another made room where it must. */
  admit(account: string): boolean {
    const held = new Map<string, Connection[]>();
    for (const connection of this.connections) {
      const list = held.get(connection.account);
      if (list) list.push(connection); else held.set(connection.account, [connection]);
    }
    const mine = held.get(account) ?? [], oldest = (of: readonly Connection[]) => of.reduce((a, b) => b.used < a.used ? b : a);
    if (mine.length < this.limits.person && this.connections.size < this.limits.computer) return true;
    // Full for everybody: whoever has the most gives one up, never somebody with as few as this person.
    const most = [...held.values()].reduce((a, b) => b.length > a.length ? b : a);
    const theirs = mine.length < this.limits.person && most.length > mine.length + 1;
    if (!theirs && !mine.length) return false;
    const goes = oldest(theirs ? most : mine);
    if (!theirs && Date.now() - goes.used < this.limits.idleMs) return false;
    goes.end("made-room");
    return true;
  }
}

const refusal = (right: PreviewRight): PreviewWord | null => {
  // No proof of the right.
  try { return right.refused(); } catch { return "failed"; }
};

class Channel implements PreviewChannel {
  private last = 0;
  private closed = false;
  readonly open = new Map<number, Connection>();
  private readonly rights = new Map<string, { right: PreviewRight; at: number }>();
  private readonly asking = new Map<string, Promise<PreviewRight | { reason: PreviewWord }>>();
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly previews: HostPreviews, readonly line: PreviewLine, private readonly gone: () => void) {}

  take(parts: readonly (PreviewAppPart | PreviewUnreadable)[]): void {
    for (const part of parts) {
      if (this.closed) return;
      const connection = this.open.get(part.id);
      if (part.kind === "open") this.begin(part, connection);
      else if (part.kind === "unreadable") this.unreadable(part.id, connection);
      // Without one it was under way when that ended.
      else if (part.kind === "data") connection?.data(part.bytes, part.packed);
      else if (part.kind === "end") connection?.appEnded();
      else if (part.kind === "took") connection?.took(part.bytes);
      else connection?.drop();
    }
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    for (const connection of [...this.open.values()]) connection.drop();
    this.gone();
  }

  /** It may have been how a later app opens one, which waits for an answer. */
  private unreadable(id: number, connection?: Connection): void {
    if (connection) return connection.end("failed");
    if (id <= this.last) return;
    this.last = id;
    this.line.send({ kind: "refused", id, reason: "failed" });
  }

  private begin({ id, workspaceId, port, family }: Extract<PreviewAppPart, { kind: "open" }>, used?: Connection): void {
    // Its number was used before: whatever this belongs to can't go on.
    if (used) return used.end("failed");
    const refuse = (reason: PreviewWord) => this.line.send({ kind: "refused", id, reason });
    if (id <= this.last) return refuse("failed");
    this.last = id;
    let who: ReturnType<PreviewLine["who"]>;
    try { who = this.line.who(workspaceId); } catch { who = { reason: "failed" }; }
    if ("reason" in who) return refuse(who.reason);
    if (!this.previews.admit(who.account)) return refuse("too-many");
    void new Connection(this, id, who.account, port, family ? [family] : [6, 4]).start(workspaceId).catch(() => this.open.get(id)?.end("failed"));
  }

  /** The workspace's checkout is looked at once for all that a page opens at a time, and again behind the back of those that come later. */
  async right(workspaceId: string): Promise<PreviewRight | { reason: PreviewWord }> {
    const known = this.rights.get(workspaceId);
    if (!known || refusal(known.right)) return this.ask(workspaceId);
    if (Date.now() - known.at > this.previews.limits.provenMs) void this.ask(workspaceId).catch(() => {});
    return known.right;
  }

  private ask(workspaceId: string): Promise<PreviewRight | { reason: PreviewWord }> {
    let asked = this.asking.get(workspaceId);
    if (!asked) {
      this.asking.set(workspaceId, asked = this.line.right(workspaceId).then(found => {
        if ("reason" in found) this.rights.delete(workspaceId);
        else this.rights.set(workspaceId, { right: found, at: Date.now() });
        return found;
      }, error => { this.rights.delete(workspaceId); throw error; }).finally(() => this.asking.delete(workspaceId)));
    }
    return asked;
  }

  /** The line is full, and doesn't say when it has room again. */
  waitForRoom(): void {
    this.retry ??= setTimeout(() => {
      this.retry = null;
      for (const connection of [...this.open.values()]) connection.pump();
    }, RETRY_MS);
  }
}

class Connection {
  /** When a byte last went either way. */
  used = Date.now();
  right: PreviewRight | null = null;
  private socket: Socket | null = null;
  /** The one that is still connecting, or whose server is still looked at. */
  private trying: Socket | null = null;
  /** What the app sent before the server was there. */
  private held: Buffer[] = [];
  /** Of the app's bytes: on their way into the server, and taken by it without the app knowing yet. */
  private unread = 0;
  private taken = 0;
  /** Of the server's: read, and not sent yet. */
  private rest: Buffer = NOTHING;
  /** What the app still takes. */
  private window = PREVIEW_LIMITS.window;
  /** Its bytes that wait here, in either direction. */
  waits = 0;
  private said = false;
  private ended = { app: false, server: false };
  private over = false;

  constructor(private readonly channel: Channel, readonly id: number, readonly account: string, private readonly port: number, private readonly families: readonly LoopbackFamily[]) {
    channel.open.set(id, this);
    channel.previews.connections.add(this);
  }

  async start(workspaceId: string): Promise<void> {
    const right = await this.channel.right(workspaceId);
    if (this.over) return;
    if ("reason" in right) return this.end(right.reason);
    const before = refusal(right);
    if (before) return this.end(before);
    this.right = right;
    const socket = await this.reach();
    // It ended meanwhile, or the right did.
    const after = this.over ? null : refusal(right);
    if (this.over || after || typeof socket === "string") {
      if (typeof socket !== "string") socket.destroy();
      return this.end(after ?? socket as string);
    }
    this.stand(socket);
  }

  /**
   * A server that was there before the connection and still is after it took that connection, so whose it is counts for
   * exactly this one. The server sees no byte before that.
   */
  private async reach(): Promise<Socket | PreviewWord> {
    const { ports, limits } = this.channel.previews;
    for (const family of this.families) {
      // Zeros' own port may be somebody's a moment later, so only somebody's own is taken as it was.
      const known = ports.known(this.port, family);
      let before = known?.owner === "theirs" ? known : await ports.look(this.port, family);
      for (let tries = 1; !this.over; tries++) {
        if (before && before.owner !== "theirs") return "not-allowed";
        const socket = await connect(this.port, family, limits.connectMs, made => { this.trying = made; });
        if (socket === "closed") break;
        if (socket === "failed") return "failed";
        const after = await ports.look(this.port, family).catch(error => { socket.destroy(); throw error; });
        if (before && after?.owner === "theirs" && after.id === before.id) return socket;
        socket.destroy();
        // Something answers, and nobody can tell what.
        if (!after && !before) return "not-allowed";
        if (tries === 3) return "failed";
        // It started anew just now.
        before = after;
      }
    }
    return "closed";
  }

  private stand(socket: Socket): void {
    this.trying = null;
    this.socket = socket;
    this.channel.line.send({ kind: "opened", id: this.id });
    socket.on("readable", () => this.pump());
    socket.on("end", () => { this.said = true; this.pump(); });
    // It also closes once both sides are done, while the last of what the server said may still wait here.
    socket.once("close", (broken: boolean) => { if (broken || !this.said) this.end("server"); });
    if (socket.destroyed) return this.end("server");
    for (const bytes of this.held.splice(0)) this.write(socket, bytes);
    if (this.ended.app) socket.end();
  }

  data(encoded: string, packed?: true): void {
    let bytes: Buffer = Buffer.from(encoded, "base64");
    if (packed) try { bytes = inflateRawSync(bytes, { maxOutputLength: PREVIEW_LIMITS.piece }); } catch { return this.end("failed"); }
    if (!bytes.length || this.ended.app || this.unread + this.taken + bytes.length > PREVIEW_LIMITS.window) return this.end("failed");
    this.used = Date.now();
    this.unread += bytes.length;
    if (this.socket) this.write(this.socket, bytes);
    else this.held.push(bytes);
    this.count();
  }

  private count(): void {
    const now = this.over ? 0 : this.unread + this.rest.length + (this.socket?.readableLength ?? 0), change = now - this.waits;
    this.waits = now;
    if (change) this.channel.previews.weigh(change);
  }

  private write(socket: Socket, bytes: Buffer): void {
    socket.write(bytes, error => {
      if (error || this.over) return;
      this.unread -= bytes.length;
      this.taken += bytes.length;
      this.count();
      if (this.taken < PREVIEW_LIMITS.window / 2) return;
      this.channel.line.send({ kind: "took", id: this.id, bytes: this.taken });
      this.taken = 0;
    });
  }

  appEnded(): void {
    if (this.ended.app) return this.end("failed");
    this.ended.app = true;
    this.socket?.end();
    this.finish();
  }

  took(bytes: number): void {
    if (this.window + bytes > PREVIEW_LIMITS.window) return this.end("failed");
    this.window += bytes;
    this.used = Date.now();
    this.pump();
  }

  /** Hands on what the server said, as far as the app and its line take it. The rest waits, and then so does the server. */
  pump(): void {
    const { socket } = this;
    while (socket && !this.over && !this.ended.server) {
      if (!this.rest.length) this.rest = socket.read() as Buffer | null ?? NOTHING;
      if (!this.rest.length) {
        if (!this.said) break;
        this.ended.server = true;
        this.channel.line.send({ kind: "end", id: this.id });
        this.finish();
        break;
      }
      const size = Math.min(this.rest.length, PIECE, this.window);
      if (!size) break;
      if (!this.channel.line.room()) { this.channel.waitForRoom(); break; }
      const bytes = this.rest.subarray(0, size);
      this.rest = this.rest.subarray(size);
      this.window -= size;
      this.used = Date.now();
      this.channel.line.send({ kind: "data", id: this.id, bytes: bytes.toString("base64") });
    }
    this.count();
  }

  /** Both sides said everything. What the server hasn't read yet still reaches it. */
  private finish(): void {
    if (!this.ended.app || !this.ended.server) return;
    this.forget();
    const { socket } = this;
    if (!socket || socket.destroyed) return this.drop();
    const timer = setTimeout(() => this.drop(), this.channel.previews.limits.lingerMs);
    timer.unref();
    socket.once("close", () => { clearTimeout(timer); this.drop(); });
  }

  /** The app gave it up, its line is gone, or it was over and its place is needed. The system has the socket back once this returns. */
  drop(): void {
    this.forget();
    this.trying?.destroy();
    this.socket?.destroy();
    this.channel.previews.connections.delete(this);
  }

  end(reason: PreviewWord): void {
    const { socket, over } = this;
    this.drop();
    if (!over) this.channel.line.send({ kind: socket ? "cut" : "refused", id: this.id, reason });
  }

  private forget(): void {
    this.over = true;
    this.held = [];
    this.rest = NOTHING;
    this.channel.open.delete(this.id);
    this.count();
  }
}
