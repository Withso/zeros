import { MAX_BRIDGE_FRAME_BYTES } from "../schemas";
import { MAX_REMOTE_INTRODUCTION_BYTES } from "../remote-pairing";
import type { RelaySession } from "../crypto/noise/relay-noise";
import {
  BODY,
  WINDOW,
  wireSize,
  sealRecord,
  openRecord,
  type Lane,
  type RecordParts,
  type StreamId,
} from "./records";

export type { Lane } from "./records";
const THRESHOLD = { bulk: 65_536, control: 16_384 };
const EMPTY = new Uint8Array();
const NO_FRAME = { seq: 0, count: 0, index: 0, total: 0, bytes: EMPTY };
const ORDER = ["control", "credit", "bulk"] as const;
type Priority = (typeof ORDER)[number];
const MAX_FRAME = MAX_BRIDGE_FRAME_BYTES + 4;

export class ReassemblyBudget {
  #available = 64 * 1024 * 1024;
  reserve(size: number) {
    if (this.#available < size) return false;
    this.#available -= size;
    return true;
  }
  release(size: number) {
    this.#available += size;
  }
}

class Channel {
  send: number;
  receive: number;
  pending = 0;
  outgoing?: { frame: Uint8Array; index: number };
  sendSeq = 0;
  receiveSeq = 0;
  constructor(size: number) {
    this.send = this.receive = size;
  }
}

function check(ok: boolean) {
  if (!ok) throw new Error("Invalid relay stream");
}

/** One stream. The owner keeps pumping records even while it stops taking bulk frames. */
export class RelayStream {
  private readonly id: StreamId;
  private readonly channels = {
    bulk: new Channel(WINDOW.bulk),
    control: new Channel(WINDOW.control),
  };
  private readonly queueIn: RecordParts[] = [];
  private partial?: { frame: Uint8Array; next: number };
  private admitted = false;
  private closed = false;
  private peerClosed = false;

  constructor(
    id: StreamId,
    private readonly session: RelaySession,
    private readonly role: "controller" | "host",
    private readonly memory: ReassemblyBudget,
  ) {
    this.id = { ...id };
  }

  admit() {
    check(!this.closed && !this.admitted);
    this.admitted = true;
  }

  private allowed(lane: Lane, senderIsHost: boolean, length: number) {
    if (!this.admitted && lane !== "control") return false;
    if (!this.admitted && !senderIsHost)
      return length <= MAX_REMOTE_INTRODUCTION_BYTES + 4;
    return length <= (lane === "bulk" ? MAX_FRAME : BODY.control);
  }

  /** On local termination abandon unencrypted results, even if the peer
   * cannot currently accept the terminal control message. Never discard
   * sealed records or roll back a sequence number. */
  discardOutgoing() {
    this.channels.control.outgoing = this.channels.bulk.outgoing = undefined;
  }

  queuedBytes(lane: Lane): number {
    return this.channels[lane].outgoing?.frame.length ?? 0;
  }

  /** Bytes on their way that the other side hasn't confirmed. It does so in steps, so some of these may have arrived. */
  unconfirmed(lane: Lane): number {
    return WINDOW[lane] - this.channels[lane].send;
  }

  /** Bytes of the frame in this lane that haven't left. */
  unsent(lane: Lane): number {
    const { outgoing } = this.channels[lane];
    return outgoing ? outgoing.frame.length - outgoing.index * BODY[lane] : 0;
  }

  /** Whether the first record of this many bytes may leave before the other side confirms more. */
  fits(lane: Lane, bytes: number): boolean {
    return wireSize(lane, Math.min(BODY[lane], bytes)) <= this.channels[lane].send;
  }

  queue(lane: Lane, frame: Uint8Array) {
    const c = this.channels[lane];
    check(
      !this.closed &&
        !c.outgoing &&
        this.allowed(lane, this.role === "host", frame.length),
    );
    check(
      frame.length > 4 &&
        new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0) ===
          frame.length - 4,
    );
    c.outgoing = { frame: Uint8Array.from(frame), index: 0 };
  }

  /** Only inspect plaintext queues here. Losing a scheduling decision must never
   * spend a nonce, advance a fragment, or give the peer credit. */
  priority(closing = false): Priority | null {
    if (this.closed) return null;
    if (
      closing
        ? this.channels.control.send >= wireSize("control", 0)
        : this.canSend("control")
    )
      return "control";
    if (
      this.channels.control.pending >= THRESHOLD.control ||
      this.channels.bulk.pending >= THRESHOLD.bulk
    )
      return "credit";
    return !closing && this.canSend("bulk") ? "bulk" : null;
  }

  /** The lane and exact wire size of the record next(closing) would return. Seals and spends nothing. */
  upcoming(closing = false): { lane: Lane; size: number } | null {
    const priority = this.priority(closing);
    if (!priority) return null;
    if (priority === "control" && closing) return { lane: "control", size: wireSize("control", 0) };
    if (priority !== "credit") {
      const { frame, index } = this.channels[priority].outgoing!;
      return { lane: priority, size: wireSize(priority, Math.min(BODY[priority], frame.length - index * BODY[priority])) };
    }
    const lane = this.channels.control.pending >= THRESHOLD.control ? "control" : "bulk";
    return { lane, size: wireSize(lane, 0) };
  }

  private canSend(lane: Lane) {
    return !!this.channels[lane].outgoing && this.fits(lane, this.unsent(lane));
  }

  private sendData(lane: Lane): Uint8Array | null {
    const c = this.channels[lane];
    if (!c.outgoing) return null;
    const { frame, index } = c.outgoing;
    const start = index * BODY[lane];
    const bytes = frame.subarray(start, start + BODY[lane]);
    const cost = wireSize(lane, bytes.length);
    if (cost > c.send) return null;
    const count = Math.ceil(frame.length / BODY[lane]);
    const packet = sealRecord(this.session, this.id, {
      kind: "data",
      lane,
      grant: c.pending,
      seq: c.sendSeq,
      index,
      count,
      total: frame.length,
      bytes,
    });
    c.send -= cost;
    this.granted(c);
    if (++c.outgoing.index === count) {
      c.outgoing = undefined;
      c.sendSeq++;
    }
    return packet;
  }

  private granted(c: Channel) {
    c.receive += c.pending;
    c.pending = 0;
  }

  /** Call only when writable. A returned record must be sent next or the stream discarded. */
  next(closing = false): Uint8Array | null {
    check(!this.closed);
    try {
      const priority = this.priority(closing);
      if (!priority) return null;
      if (priority === "control")
        return closing ? this.finish() : this.sendData("control");
      if (priority === "bulk") return this.sendData("bulk");
      for (const lane of ["control", "bulk"] as const) {
        const c = this.channels[lane];
        if (c.pending < THRESHOLD[lane]) continue;
        const packet = sealRecord(this.session, this.id, {
          ...NO_FRAME,
          kind: "credit",
          lane,
          grant: c.pending,
        });
        this.granted(c);
        return packet;
      }
      throw new Error("Missing relay credit");
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  /** Control frames return immediately. Bulk credit is earned only in takeBulk. */
  receive(packet: Uint8Array): Uint8Array | null {
    check(!this.closed);
    try {
      const part = openRecord(this.session, this.id, packet);
      const c = this.channels[part.lane];
      check(c.send + part.grant <= WINDOW[part.lane]);
      c.send += part.grant;
      if (part.kind === "credit") return null;
      check(c.receive >= packet.length);
      c.receive -= packet.length;
      if (part.kind === "close") {
        this.peerClosed = this.queueIn.length === 0 && !this.partial;
        this.abort();
        return null;
      }
      check(this.allowed(part.lane, this.role === "controller", part.total));
      if (part.lane === "control") {
        check(part.seq === c.receiveSeq++ && part.count === 1);
        c.pending += packet.length;
        return part.bytes;
      }
      this.queueIn.push(part);
      return null;
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  takeBulk(): Uint8Array | null {
    check(!this.closed);
    const c = this.channels.bulk;
    try {
      while (this.queueIn.length) {
        const part = this.queueIn[0];
        check(
          part.seq === c.receiveSeq && part.index === (this.partial?.next ?? 0),
        );
        if (!this.partial) {
          if (!this.memory.reserve(part.total)) return null;
          this.partial = { frame: new Uint8Array(part.total), next: 0 };
        }
        const { frame } = this.partial;
        check(frame.length === part.total);
        frame.set(part.bytes, part.index * BODY.bulk);
        this.queueIn.shift();
        c.pending += wireSize("bulk", part.bytes.length);
        if (++this.partial.next === part.count) {
          this.partial = undefined;
          c.receiveSeq++;
          this.memory.release(part.total);
          return frame;
        }
      }
      return null;
    } catch (error) {
      this.abort();
      throw error;
    }
  }

  finish() {
    check(!this.closed);
    try {
      if (this.channels.control.send < wireSize("control", 0)) return null;
      return sealRecord(this.session, this.id, {
        ...NO_FRAME,
        kind: "close",
        lane: "control",
        grant: 0,
      });
    } finally {
      this.abort();
    }
  }

  /** A lost last record has no successor to expose the nonce gap. A carrier
   * disconnect or deadline without authenticated close requires reconciliation. */
  endOfInput(): "closed" | "interrupted" {
    this.abort();
    return this.peerClosed ? "closed" : "interrupted";
  }

  abort() {
    if (this.closed) return;
    this.closed = true;
    this.session.close();
    if (this.partial) this.memory.release(this.partial.frame.length);
    this.partial = undefined;
    this.queueIn.length = 0;
    this.channels.control.outgoing = this.channels.bulk.outgoing = undefined;
  }
}

/** One host socket shared by independent encrypted streams. There is no
 * ciphertext queue here. The caller writes each result immediately, or drops
 * the connection if the write fails. Remove streams on carrier teardown. */
export class RelayWriter {
  private readonly streams = new Set<RelayStream>();
  private readonly closing = new Set<RelayStream>();
  private readonly last = new Map<Priority, RelayStream>();

  add(stream: RelayStream) {
    this.streams.add(stream);
  }

  close(stream: RelayStream) {
    check(this.streams.has(stream));
    this.closing.add(stream);
  }

  remove(stream: RelayStream) {
    this.streams.delete(stream);
    this.closing.delete(stream);
    for (const [priority, last] of this.last)
      if (last === stream) this.last.delete(priority);
  }

  /** `allow` may hold back a record by its lane and wire size, for example to pace the socket; nothing is sealed for it. */
  next(bufferedAmount: number, allow?: (lane: Lane, size: number) => boolean): Uint8Array | null {
    check(Number.isSafeInteger(bufferedAmount) && bufferedAmount >= 0);
    if (bufferedAmount >= wireSize("bulk", BODY.bulk)) return null;
    const streams = [...this.streams];
    for (const priority of ORDER) {
      const previous = this.last.get(priority);
      const start = previous ? streams.indexOf(previous) + 1 : 0;
      for (let i = 0; i < streams.length; i++) {
        const stream = streams[(start + i) % streams.length];
        const closing = this.closing.has(stream);
        if (stream.priority(closing) !== priority) continue;
        const record = allow && stream.upcoming(closing);
        if (record && !allow(record.lane, record.size)) continue;
        this.last.set(priority, stream);
        if (closing && priority === "control") this.remove(stream);
        return stream.next(closing);
      }
    }
    return null;
  }
}
