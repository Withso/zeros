import { readSync } from "node:fs";
import { connect as connectTo, type Socket } from "node:net";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PREVIEW_LIMITS, type PREVIEW_CUTS, type PreviewAppPart, type PreviewHostPart, type PreviewServer, type PreviewUnreadable } from "@zeros/protocol/remote-previews";
import { PortListeners, portSystem, type LoopbackFamily, type PortSystem } from "./port-listeners";
import { PreviewServers } from "./preview-servers";
import type { PreviewShare } from "./preview-share";
import { PORT } from "./space/space";
import type { HostSpaces } from "./spaces";

/** Why not, in a word: one of the protocol's, or the one with which this computer refuses the device everything. */
export type PreviewWord = (typeof PREVIEW_CUTS)[number] | (string & {});
/** Whose closed space of which workspace. It has a network of its own. */
export interface PreviewSpace { native: string; account: string }
/** What somebody may do in one workspace, asked again for as long as anything is open. Null: they may. */
export interface PreviewRight {
  refused(): PreviewWord | null;
  /** What they run there runs in this. Then a page leads into it, and never to this computer. */
  space?: PreviewSpace;
}
/** One app's line to this computer. */
export interface PreviewLine {
  /** Who asks for a page there, before anything is done for them. */
  who(workspaceId: string): { account: string } | { reason: PreviewWord };
  right(workspaceId: string): Promise<PreviewRight | { reason: PreviewWord }>;
  send(parts: PreviewHostPart[]): void;
  /** Whether it takes more now. */
  room(): boolean;
  /** It goes over the Relay, which counts what it carries. */
  relayed?: boolean;
  /** Whether anybody but this person can use this computer now. */
  others?(account: string): boolean;
}
/** Whoever waits for a connection, and closes what is tried for it when they give it up. */
interface Asker {
  readonly over: boolean;
  trying?: { destroy(): unknown } | null;
  /** A program inside a closed space tries it, which takes a moment to stop. */
  inside?: boolean;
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
/** Around the parts of a frame, and around the bytes of one part. */
const AROUND_FRAME = 40, AROUND_PART = 80;
/** With less room than this left, a frame goes as it is. */
const WORTH_FILLING = 4 * 1024;
/** Below this, packing gains nothing. After a piece that didn't get smaller, this many go as they are. */
const TINY = 256, DULL = 15;
/** An app that lets this many words wait doesn't listen. Its line takes them in any case, and ends once it has too much. */
const MANY_WORDS = 1_024;
/** What servers say within this time goes together. */
const GATHER_MS = 5;
const RETRY_MS = 20;
/** Packing holds up the whole program, so other work gets its turn after this long. */
const TURN_MS = 8;
const NOTHING = Buffer.alloc(0);
const NOBODY = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "ENETUNREACH", "EHOSTUNREACH", "EAFNOSUPPORT"]);
/** The only two addresses that anything here ever connects to. */
const LOOPBACK: Readonly<Record<LoopbackFamily, string>> = { 4: "127.0.0.1", 6: "::1" };
/** As `localhost` takes them. */
const BOTH: readonly LoopbackFamily[] = [6, 4];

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
 * What a server said that nobody has read, when a write to it fails. Often that is why it takes no more. Node closes such a
 * socket at once, and would lose it.
 */
function lastWords(socket: Socket): Buffer {
  const { fd = -1 } = (socket as unknown as { _handle?: { fd?: number } | null })._handle ?? {}, said: Buffer[] = [];
  if (fd < 0) return NOTHING;
  // It never waits, and fails when nothing more is there.
  try {
    for (let left = PREVIEW_LIMITS.window; left > 0;) {
      const piece = Buffer.alloc(Math.min(left, PIECE)), read = readSync(fd, piece);
      if (!read) break;
      said.push(piece.subarray(0, read));
      left -= read;
    }
  } catch { /* that was all */ }
  return Buffer.concat(said);
}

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
  /** In the order in which they have their turn. */
  private readonly channels = new Set<Channel>();
  private readonly timer = setInterval(() => this.recheck(), 1_000);
  private readonly saving = setInterval(() => this.share?.save(), 60_000);
  private turn: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly found: PreviewServers;
  /** Without them, nobody whose terminal is closed off has pages. */
  spaces: Pick<HostSpaces, "openFor"> | null = null;

  constructor(readonly share: PreviewShare | null = null, readonly ports: Pick<PortListeners, "known" | "look"> = new PortListeners(), readonly limits: { readonly [name in keyof typeof PREVIEW_HOST_LIMITS]: number } = PREVIEW_HOST_LIMITS, system: PortSystem = portSystem()!) {
    this.found = new PreviewServers(system, (port, waitMs, space) => this.reach(port, BOTH, { over: false }, waitMs, space));
    this.timer.unref();
    this.saving.unref();
  }

  open(line: PreviewLine): PreviewChannel {
    const channel: Channel = new Channel(this, line, () => this.channels.delete(channel));
    this.channels.add(channel);
    return channel;
  }

  /** What a person can open of the workspace in this folder, or in their closed space of it. */
  async servers(folder: string, space?: PreviewSpace): Promise<PreviewServer[]> {
    if (!space) return this.found.list(folder);
    const open = this.spaces?.openFor(space.native, space.account);
    return open ? this.found.list("/workspace", { ...space, pid: open.pid }) : [];
  }

  /**
   * A server that was there before the connection and still is after it took that connection, so whose it is counts for
   * exactly this one. The server sees no byte before that. `asker` closes the one it is trying when it gives this up.
   */
  async reach(port: number, families: readonly LoopbackFamily[], asker: Asker, waitMs = this.limits.connectMs, space?: PreviewSpace): Promise<{ socket: Socket; takers?: readonly string[] } | PreviewWord> {
    if (space) return this.reachInside(space, port, families, asker, waitMs);
    const { ports } = this;
    for (const family of families) {
      // Zeros' own port may be somebody's a moment later, so only somebody's own is taken as it was.
      const known = ports.known(port, family);
      let before = known?.owner === "theirs" ? known : await ports.look(port, family);
      for (let tries = 1; !asker.over; tries++) {
        if (before && before.owner !== "theirs") return "not-allowed";
        const socket = await connect(port, family, waitMs, made => { asker.trying = made; });
        if (socket === "closed") break;
        if (socket === "failed") return "failed";
        const after = await ports.look(port, family).catch(error => { socket.destroy(); throw error; });
        if (before && after?.owner === "theirs" && after.id === before.id) return { socket, takers: after.takers };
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

  /** The program inside connects, so nothing outside can answer. Of Zeros there is only the space's own way out. */
  private async reachInside({ native, account }: PreviewSpace, port: number, families: readonly LoopbackFamily[], asker: Asker, waitMs: number): Promise<{ socket: Socket } | PreviewWord> {
    if (port === PORT) return "not-allowed";
    for (const family of families) {
      if (asker.over) break;
      const space = this.spaces?.openFor(native, account);
      if (!space) continue;
      asker.inside = true;
      const there = await space.connect(port, family, waitMs, asked => { asker.trying = asked; }).finally(() => { asker.inside = false; });
      if (there !== "closed") return typeof there === "string" ? there : { socket: there };
    }
    return "closed";
  }

  /** Something waits to be said, on whichever line. */
  wake(after = GATHER_MS): void {
    const at = performance.now() + after;
    if (this.turn && this.turn.at <= at) return;
    if (this.turn) clearTimeout(this.turn.timer);
    this.turn = { at, timer: setTimeout(() => { this.turn = null; this.say(); }, after) };
  }

  /** One frame for each person in turn, so that a large page of one doesn't hold up another's. */
  private say(): void {
    const until = performance.now() + TURN_MS;
    let later: number, next: Channel | undefined;
    do {
      later = Infinity;
      next = undefined;
      for (const channel of this.channels) {
        if (!channel.waits) continue;
        // A line doesn't say when it has room again.
        const wait = !channel.line.room() ? RETRY_MS : channel.line.relayed ? this.share?.wait() ?? 0 : 0;
        if (!wait) { next = channel; later = 0; break; }
        later = Math.min(later, wait);
      }
      if (!next) break;
      const bytes = next.frame(until);
      if (next.line.relayed && next.account) this.share?.sent(bytes, next.account);
      this.hadTurn(next);
      if (!bytes) { later = RETRY_MS; break; }
    } while (performance.now() < until);
    this.pause();
    if (later !== Infinity) this.wake(later);
  }

  /** The next turn is somebody else's, however many lines this person has. */
  private hadTurn(channel: Channel): void {
    const theirs = [...this.channels].filter(other => other !== channel && other.account !== null && other.account === channel.account);
    // It may have closed while it was written to.
    for (const one of [...theirs, channel]) if (this.channels.delete(one)) this.channels.add(one);
  }

  /** Ends the pages of whoever had their part of the day. What goes no way over the Relay goes on. */
  pause(): void {
    if (!this.share) return;
    const answers = new Map<string, ReturnType<PreviewShare["paused"]>>();
    for (const connection of [...this.connections]) {
      if (connection.over || !connection.relayed) continue;
      const { account } = connection;
      if (!answers.has(account)) answers.set(account, connection.paused());
      const paused = answers.get(account);
      if (paused) connection.end("paused", paused.resetIn);
    }
  }

  /** Ends what its person may no longer open. */
  recheck(): void {
    this.pause();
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
    clearInterval(this.saving);
    if (this.turn) clearTimeout(this.turn.timer);
    this.share?.save();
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
    return !this.connections.has(goes);
  }
}

const refusal = (right: PreviewRight): PreviewWord | null => {
  // No proof of the right.
  try { return right.refused(); } catch { return "failed"; }
};

class Channel implements PreviewChannel {
  /** Whose line it is, known once they ask for a page. */
  account: string | null = null;
  private last = 0;
  private closed = false;
  readonly open = new Map<number, Connection>();
  private readonly rights = new Map<string, { right: PreviewRight; at: number }>();
  private readonly asking = new Map<string, Promise<PreviewRight | { reason: PreviewWord }>>();
  /** What was said and isn't a server's bytes. Whatever was said of the same connection before is in an earlier frame. */
  private readonly words: PreviewHostPart[] = [];
  /** Whose server said something that the app takes, in the order in which they have their turn. */
  private readonly ready = new Set<Connection>();
  /** It didn't fit the last frame. */
  private left: { part: PreviewHostPart; size: number } | null = null;

  constructor(readonly previews: HostPreviews, readonly line: PreviewLine, private readonly gone: () => void) {}

  take(parts: readonly (PreviewAppPart | PreviewUnreadable)[]): void {
    const bytes = parts.reduce((sum, part) => sum + AROUND_PART + (part.kind === "data" ? part.bytes.length : 0), AROUND_FRAME);
    this.takeEach(parts);
    if (this.line.relayed && this.account) this.previews.share?.heard(bytes, this.account);
  }

  private takeEach(parts: readonly (PreviewAppPart | PreviewUnreadable)[]): void {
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
    for (const connection of [...this.open.values()]) connection.drop();
    this.gone();
  }

  /** It may have been how a later app opens one, which waits for an answer. */
  private unreadable(id: number, connection?: Connection): void {
    if (connection) return connection.end("failed");
    if (id <= this.last) return;
    this.last = id;
    this.say({ kind: "refused", id, reason: "failed" });
  }

  private begin({ id, workspaceId, port, family }: Extract<PreviewAppPart, { kind: "open" }>, used?: Connection): void {
    // Its number was used before: whatever this belongs to can't go on.
    if (used) return used.end("failed");
    const refuse = (reason: PreviewWord, resetIn?: number) => this.say({ kind: "refused", id, reason, ...(resetIn !== undefined && { resetIn }) });
    if (id <= this.last) return refuse("failed");
    this.last = id;
    let who: ReturnType<PreviewLine["who"]>;
    try { who = this.line.who(workspaceId); } catch { who = { reason: "failed" }; }
    if ("reason" in who) return refuse(who.reason);
    this.account = who.account;
    const paused = this.paused();
    if (paused) return refuse("paused", paused.resetIn);
    if (!this.previews.admit(who.account)) return refuse("too-many");
    void new Connection(this, id, who.account, port, family ? [family] : BOTH).start(workspaceId).catch(() => this.open.get(id)?.end("failed"));
  }

  paused(): { resetIn?: number } | null {
    const { account, line } = this;
    return line.relayed && account !== null && this.previews.share?.paused(account, line.others?.(account) ?? false) || null;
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

  get waits(): boolean { return !this.closed && (this.words.length > 0 || this.ready.size > 0 || !!this.left); }

  say(part: PreviewHostPart): void {
    if (this.closed) return;
    this.words.push(part);
    if (this.words.length > MANY_WORDS) this.frame(0);
    this.previews.wake();
  }

  /** `connection` has something to say, or has nothing any more. */
  speaks(connection: Connection, something: boolean): void {
    if (!something) this.ready.delete(connection);
    else if (!this.closed) { this.ready.add(connection); this.previews.wake(); }
  }

  /** Sends one frame of what waits, and says how large it was. After `until` it packs no more into it. */
  frame(until: number): number {
    const parts: PreviewHostPart[] = [];
    let size = AROUND_FRAME;
    const fits = (part: PreviewHostPart, more: number) => {
      if (size + more > PREVIEW_LIMITS.frame) return false;
      parts.push(part);
      size += more;
      return true;
    };
    if (this.left) fits(this.left.part, this.left.size);
    this.left = null;
    while (parts.length < PREVIEW_LIMITS.parts) {
      const [word] = this.words;
      if (word) {
        if (!fits(word, JSON.stringify(word).length + 1)) break;
        this.words.shift();
        continue;
      }
      const [connection] = this.ready;
      if (!connection || PREVIEW_LIMITS.frame - size < WORTH_FILLING || (parts.length && performance.now() > until)) break;
      // It goes to the end of the row when it has more.
      this.ready.delete(connection);
      const part = connection.next(), more = AROUND_PART + part.bytes.length;
      if (!fits(part, more)) { this.left = { part, size: more }; break; }
    }
    if (!parts.length) return 0;
    this.line.send(parts);
    return size;
  }
}

class Connection {
  /** When a byte last went either way. */
  used = Date.now();
  right: PreviewRight | null = null;
  private socket: Socket | null = null;
  /** The one that is still connecting, or whose server is still looked at. */
  trying: Asker["trying"] = null;
  inside = false;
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
  /** So many pieces go without a try to pack them. */
  private dull = 0;
  private ended = { app: false, server: false };
  /** The server broke it off. What it said before that is still on its way to the app. */
  private broken = false;
  private unheard: Buffer = NOTHING;
  over = false;

  constructor(private readonly channel: Channel, readonly id: number, readonly account: string, private readonly port: number, private readonly families: readonly LoopbackFamily[]) {
    channel.open.set(id, this);
    channel.previews.connections.add(this);
  }

  get relayed(): boolean { return this.channel.line.relayed === true; }
  paused(): { resetIn?: number } | null { return this.channel.paused(); }

  async start(workspaceId: string): Promise<void> {
    const right = await this.channel.right(workspaceId);
    if (this.over) return;
    if ("reason" in right) return this.end(right.reason);
    const before = refusal(right);
    if (before) return this.end(before);
    this.right = right;
    const there = await this.channel.previews.reach(this.port, this.families, this, undefined, right.space);
    // It ended meanwhile, or the right did.
    const after = this.over ? null : refusal(right);
    if (this.over || after || typeof there === "string") {
      if (typeof there !== "string") there.socket.destroy();
      return this.end(after ?? there as string);
    }
    this.stand(there.socket);
  }

  private stand(socket: Socket): void {
    this.trying = null;
    this.socket = socket;
    this.channel.say({ kind: "opened", id: this.id });
    socket.on("readable", () => this.pump());
    socket.on("end", () => { this.said = true; this.pump(); });
    // It also closes once both sides are done, while the last of what the server said may still wait here.
    socket.once("close", (broken: boolean) => { if (broken || !this.said) this.breaks(); });
    if (socket.destroyed) return this.breaks();
    for (const bytes of this.held.splice(0)) this.write(socket, bytes);
    if (this.ended.app) socket.end();
  }

  private breaks(): void {
    if (this.over) return;
    this.broken = true;
    this.rest = Buffer.concat([this.rest, this.socket?.read() as Buffer | null ?? NOTHING, this.unheard]);
    this.unheard = NOTHING;
    this.pump();
  }

  data(encoded: string, packed?: true): void {
    // Nobody is there to hear it, and the app is about to know.
    if (this.broken) return;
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
      if (error && !this.over && !this.unheard.length) this.unheard = lastWords(socket);
      if (error || this.over) return;
      this.unread -= bytes.length;
      this.taken += bytes.length;
      this.count();
      if (this.taken < PREVIEW_LIMITS.window / 2) return;
      this.channel.say({ kind: "took", id: this.id, bytes: this.taken });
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

  /** Takes what the server said once the last of it went on. Until then the server waits. */
  pump(): void {
    const { socket } = this;
    if (!socket || this.over || (this.ended.server && !this.broken)) return;
    if (!this.rest.length) this.rest = socket.read() as Buffer | null ?? NOTHING;
    if (!this.rest.length && this.broken) return this.end("server");
    if (!this.rest.length && this.said) {
      this.ended.server = true;
      this.channel.say({ kind: "end", id: this.id });
      this.finish();
    }
    this.count();
    this.channel.speaks(this, !this.over && this.rest.length > 0 && this.window > 0);
  }

  /** The next piece for a frame. Only with something to say. */
  next(): Extract<PreviewHostPart, { kind: "data" }> {
    let bytes = this.rest.subarray(0, Math.min(PREVIEW_LIMITS.piece, this.window)), packed: Buffer | null = null;
    if (this.dull > 0) this.dull--;
    else if (bytes.length > TINY) {
      // Each piece by itself: what one page can see of a size says nothing about another's bytes.
      packed = deflateRawSync(bytes, { level: 3 });
      if (packed.length > Math.min(PIECE, bytes.length * 0.9)) { packed = null; this.dull = DULL; }
    }
    if (!packed) bytes = bytes.subarray(0, PIECE);
    this.rest = this.rest.subarray(bytes.length);
    this.window -= bytes.length;
    this.used = Date.now();
    this.pump();
    return { kind: "data", id: this.id, bytes: (packed ?? bytes).toString("base64"), ...(packed && { packed: true as const }) };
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
    // What a closed space still tries counts until that says it is over (`start`).
    if (!this.inside) this.channel.previews.connections.delete(this);
  }

  end(reason: PreviewWord, resetIn?: number): void {
    const { socket, over } = this;
    this.drop();
    if (!over) this.channel.say({ kind: socket ? "cut" : "refused", id: this.id, reason, ...(resetIn !== undefined && { resetIn }) });
  }

  private forget(): void {
    this.over = true;
    this.held = [];
    this.rest = NOTHING;
    this.channel.open.delete(this.id);
    this.channel.speaks(this, false);
    this.count();
  }
}
