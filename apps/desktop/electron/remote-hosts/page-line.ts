// This Mac's end of the line to pages on another computer (remote-previews.ts of the protocol).
import { Duplex } from "node:stream";
import { inflateRawSync } from "node:zlib";
import { PREVIEW_CUTS, PREVIEW_LIMITS, type PreviewAppPart, type PreviewHostPart, type PreviewUnreadable } from "@zeros/protocol/remote-previews";
import { RelayPace } from "../../src/engine/transport/relay-wire";
import type { PageReason } from "../../shared/remote-pages";

export class PageRefused extends Error {
  constructor(readonly reason: PageReason, readonly resetIn?: number) { super(reason); }
}
/** The session with that computer, as far as its pages need it. */
export interface PageCarrier {
  /** False once it is gone. */
  send(parts: PreviewAppPart[]): boolean;
  /** Whether it takes more now, so that a chat's next word doesn't stand behind a page's upload. */
  room(): boolean;
  relayed: boolean;
}

/** What fits a frame as it is, with everything around it. */
const PIECE = 47 * 1024, AROUND_FRAME = 40, AROUND_PART = 80, WORTH_FILLING = 4 * 1024;
const GATHER_MS = 2, RETRY_MS = 20;
const known = new Set<string>(PREVIEW_CUTS);
/** Only whoever may open a page hears one of these. */
const ANSWERS: ReadonlySet<PageReason> = new Set(["closed", "not-allowed", "too-many", "paused", "server", "made-room"]);
const said = ({ reason, resetIn }: { reason: string; resetIn?: number }) => new PageRefused(known.has(reason) ? reason as PageReason : "failed", resetIn);

/** All connections of this Mac to pages of one computer, for as long as its session lasts. */
export class PageLine {
  private last = 0;
  private readonly open = new Map<number, PageConnection>();
  private readonly words: PreviewAppPart[] = [];
  /** Who has bytes that the computer takes, in the order in which they have their turn. */
  private readonly ready = new Set<PageConnection>();
  /** Half of what the Relay lets one device send, so that chats have the other. */
  private readonly pace: RelayPace | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  closed = false;

  constructor(private readonly carrier: PageCarrier) { this.pace = carrier.relayed ? new RelayPace(0.5) : null; }

  /** One to a port there, as `localhost` or by one loopback. It takes bytes at once, says `connect` once it stands, and fails with a {@link PageRefused}. */
  connect(workspaceId: string, port: number, family?: 4 | 6): PageConnection {
    const id = ++this.last, connection = new PageConnection(this, id);
    if (this.closed) { connection.destroy(new PageRefused("offline")); return connection; }
    this.open.set(id, connection);
    this.say({ kind: "open", id, workspaceId, port, ...(family && { family }) });
    return connection;
  }

  /** Whether this person may open pages of that workspace, as each connection asks it. Nobody serves one at this port. */
  allowed(workspaceId: string): Promise<void> {
    const asks = this.connect(workspaceId, 1);
    return new Promise((done, fail) => asks.once("connect", () => { asks.destroy(); done(); })
      .on("error", (error: PageRefused) => ANSWERS.has(error.reason) ? done() : fail(error)));
  }

  take(parts: readonly (PreviewHostPart | PreviewUnreadable)[]): void {
    for (const part of parts) {
      // Without one it was under way when that ended.
      const connection = this.open.get(part.id);
      if (!connection) continue;
      if (part.kind === "opened") connection.stands();
      else if (part.kind === "data") connection.hears(part.bytes, part.packed);
      else if (part.kind === "end") connection.hearsEnd();
      else if (part.kind === "took") connection.took(part.bytes);
      else if (part.kind === "unreadable") connection.destroy(new PageRefused("failed"));
      else { this.over(part.id); if (part.reason === "server") connection.breaks(said(part)); else connection.destroy(said(part)); }
    }
  }

  /** The session ended, and every connection with it. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.words.length = 0;
    const all = [...this.open.values()];
    this.open.clear();
    this.ready.clear();
    for (const connection of all) connection.destroy(new PageRefused("offline"));
  }

  say(part: PreviewAppPart): void {
    if (this.closed) return;
    this.words.push(part);
    this.wake();
  }

  speaks(connection: PageConnection, something: boolean): void {
    if (!something) this.ready.delete(connection);
    else if (!this.closed) { this.ready.add(connection); this.wake(); }
  }

  /** Nothing more is said of it. False: the other side knew that already. */
  over(id: number): boolean {
    const connection = this.open.get(id);
    if (connection) this.ready.delete(connection);
    return this.open.delete(id);
  }

  private wake(after = GATHER_MS): void { this.timer ??= setTimeout(() => { this.timer = null; this.speak(); }, after); }

  private speak(): void {
    while (!this.closed && (this.words.length || this.ready.size)) {
      const wait = this.carrier.room() ? this.pace?.wait("bulk", PREVIEW_LIMITS.frame) ?? 0 : RETRY_MS;
      if (wait) return this.wake(wait);
      const { parts, size } = this.frame();
      this.pace?.spend("bulk", size);
      if (!this.carrier.send(parts)) return this.close();
    }
  }

  private frame(): { parts: PreviewAppPart[]; size: number } {
    const parts: PreviewAppPart[] = [];
    let size = AROUND_FRAME;
    while (parts.length < PREVIEW_LIMITS.parts && PREVIEW_LIMITS.frame - size >= WORTH_FILLING) {
      // What was said of a connection before its bytes goes before them.
      const word = this.words.shift();
      if (word) { parts.push(word); size += JSON.stringify(word).length + 1; continue; }
      const [connection] = this.ready;
      if (!connection) break;
      this.ready.delete(connection);
      const part = connection.next(Math.floor((PREVIEW_LIMITS.frame - size - AROUND_PART) / 4) * 3);
      parts.push(part);
      size += AROUND_PART + part.bytes.length;
    }
    return { parts, size };
  }
}

/** Bytes to a server there and back. Either side may say its last and still listen. */
export class PageConnection extends Duplex {
  /** It stands: a server there took it. */
  opened = false;
  private readonly heard: Buffer[] = [];
  /** Of what was heard: how much the computer may not know yet that it was taken, and how much of its window is used. */
  private unsaid = 0;
  private used = 0;
  private rest: { bytes: Buffer; done: (error?: Error | null) => void } | null = null;
  private window = PREVIEW_LIMITS.window;
  private last = false;
  private broken: PageRefused | null = null;

  constructor(private readonly line: PageLine, readonly id: number) { super({ allowHalfOpen: true }); }

  stands(): void { this.opened = true; this.emit("connect"); }

  hears(encoded: string, packed?: true): void {
    let bytes: Buffer = Buffer.from(encoded, "base64");
    if (packed) try { bytes = inflateRawSync(bytes, { maxOutputLength: PREVIEW_LIMITS.piece }); } catch { return void this.destroy(new PageRefused("failed")); }
    this.used += bytes.length;
    if (!bytes.length || this.last || this.used > PREVIEW_LIMITS.window) return void this.destroy(new PageRefused("failed"));
    this.heard.push(bytes);
    if (this.readableLength < this.readableHighWaterMark) this._read();
  }

  hearsEnd(): void {
    if (this.last) return void this.destroy(new PageRefused("failed"));
    this.last = true;
    if (!this.heard.length) this.push(null);
  }

  /** Its server broke it off. What that said before is read first, as from a socket: often it is why. */
  breaks(why: PageRefused): void {
    this.broken = why;
    this.rest = null;
    this.breakOff();
  }
  private breakOff(): void { if (this.broken && !this.heard.length && !this.readableLength) this.destroy(this.broken); }
  override read(size?: number): unknown {
    const bytes: unknown = super.read(size);
    this.breakOff();
    return bytes;
  }

  took(bytes: number): void {
    this.window += bytes;
    if (this.window > PREVIEW_LIMITS.window) return void this.destroy(new PageRefused("failed"));
    this.line.speaks(this, !!this.rest);
  }

  /** A piece for a frame. It goes as it is: packed with something that a page chose, a secret beside it would show in the size. */
  next(room: number): PreviewAppPart & { kind: "data" } {
    const { bytes, done } = this.rest!, piece = bytes.subarray(0, Math.min(PIECE, room, this.window));
    this.window -= piece.length;
    this.rest = piece.length < bytes.length ? { bytes: bytes.subarray(piece.length), done } : null;
    if (this.rest) this.line.speaks(this, this.window > 0); else done();
    return { kind: "data", id: this.id, bytes: piece.toString("base64") };
  }

  override _read(): void {
    for (let more = true; more && this.heard.length;) {
      const bytes = this.heard.shift()!;
      this.unsaid += bytes.length;
      more = this.push(bytes);
    }
    if (this.unsaid >= PREVIEW_LIMITS.window / 2) {
      this.used -= this.unsaid;
      this.line.say({ kind: "took", id: this.id, bytes: this.unsaid });
      this.unsaid = 0;
    }
    if (this.last && !this.heard.length) this.push(null);
    this.breakOff();
  }

  override _write(chunk: Buffer, _: BufferEncoding, done: (error?: Error | null) => void): void {
    if (!chunk.length) return done();
    // It hears why when everything is read.
    if (this.broken) return;
    this.rest = { bytes: chunk, done };
    this.line.speaks(this, this.window > 0);
  }

  override _final(done: (error?: Error | null) => void): void {
    this.line.say({ kind: "end", id: this.id });
    done();
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    // It is over by itself once both sides said their last.
    const over = this.last && this.writableFinished;
    if (this.line.over(this.id) && !over) this.line.say({ kind: "cut", id: this.id });
    this.heard.length = 0;
    this.rest = null;
    done(error);
  }

  // What a socket has and `http` asks for. The line looks after all of it.
  setNoDelay(): this { return this; }
  setKeepAlive(): this { return this; }
  setTimeout(): this { return this; }
  ref(): this { return this; }
  unref(): this { return this; }
}
