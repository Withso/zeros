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
  next(): Uint8Array | null {
    check(!this.closed);
    try {
      const control = this.sendData("control");
      if (control) return control;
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
      return this.sendData("bulk");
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
