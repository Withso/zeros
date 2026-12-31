// Shared by the two ends of the development relay. One pump per carrier.
// Only complete length-prefixed frames cross the application boundary.
import { EventEmitter } from "node:events";
import type { RelaySession } from "@zeros/protocol/relay/noise";
import { BODY, WINDOW, wireSize, type StreamId } from "@zeros/protocol/relay/records";
import { ReassemblyBudget, RelayStream, RelayWriter, type Lane } from "@zeros/protocol/relay/stream";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import { RemoteFrameDecoder } from "./remote-frames";

/** Why this side ended a stream by itself. */
export type StreamEnding = "damaged-record" | "too-much-waiting" | "lasted-a-day";
export interface RecordSink {
  send(packet: Uint8Array): void;
  /** Without a reason, the reader or the other side ended it. */
  close(why?: StreamEnding): void;
  readonly bufferedAmount?: number;
  /** Bytes that were sent and haven't left this computer yet, where that is known. */
  readonly onTheWay?: number;
}

export function decodeRelayFrame(bytes: Uint8Array): unknown {
  const decoder = new RemoteFrameDecoder();
  decoder.append(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const first = decoder.next();
  if (!first || first.bytes + 4 !== bytes.length) throw new Error("invalid-relay-frame");
  return first.frame;
}

export function requestLane(frame: unknown): Lane {
  const f = frame as { type?: string; request?: { operation?: string } } | null;
  return f?.type === "answer" || (f?.type === "operate" && f.request?.operation === "AGENT_CANCEL") ? "control" : "bulk";
}

const key = (id: StreamId) => id.streamId.toString() + ":" + id.generation;

const wireSizeLimit = (lane: Lane) => wireSize(lane, BODY[lane]);

/** The room's limits for one host socket (apps/relay meter.rateLimits): messages and bytes per second, and burst sizes. */
export const RELAY_SOCKET_RATES = {
  bulk: { messages: 50, burst: 200, bytes: 2 ** 21, capacity: 2 ** 23 },
  control: { messages: 20, burst: 40, bytes: 65536, capacity: 65536 },
} as const;
/** An older room charges records from both ends of a stream to the host socket's buckets, so each end keeps under half. */
export const RELAY_SHARED_RATE_SHARE = 0.45;
/** A room that says `rates: "split"` charges each socket only for its own; the rest is headroom for the host's commands. */
export const RELAY_SPLIT_RATE_SHARE = 0.8;

function paceLimit(lane: Lane, share: number, admitted = 0) {
  const rates = RELAY_SOCKET_RATES[lane];
  const messages = lane === "bulk" ? Math.max(rates.messages, 5 * admitted) : rates.messages;
  return {
    messages: messages * share, burst: Math.max(1, Math.floor((lane === "bulk" ? 4 * messages : rates.burst) * share)),
    bytes: rates.bytes * share,
    // Never below one largest record, or it could not be sent at all. Only an equally large record from the
    // other end at the same moment could then reach the room's limit.
    capacity: Math.max(rates.capacity * share, wireSizeLimit(lane)),
  };
}

/**
 * Token buckets mirroring the room's, at a share of its rates. The room closes
 * a stream with "quota" on any miss, so a sender waits for a refill instead.
 */
export class RelayPace {
  private readonly lanes: Record<Lane, { at: number; messages: number; bytes: number; limit: ReturnType<typeof paceLimit> }>;

  // Empty at first: the room starts a host socket's buckets empty when it replaces a live one, and carries a
  // previous socket's spending over otherwise.
  constructor(share = RELAY_SHARED_RATE_SHARE, private readonly now = () => performance.now()) {
    const at = this.now();
    this.lanes = {
      bulk: { at, messages: 0, bytes: 0, limit: paceLimit("bulk", share) },
      control: { at, messages: 0, bytes: 0, limit: paceLimit("control", share) },
    };
  }

  /** Paces at another share from now on, keeping what is already spent. */
  setShare(share: number, admitted = 0) {
    for (const lane of ["bulk", "control"] as const) {
      const bucket = this.refill(lane);
      bucket.limit = paceLimit(lane, share, admitted);
      bucket.messages = Math.min(bucket.messages, bucket.limit.burst);
      bucket.bytes = Math.min(bucket.bytes, bucket.limit.capacity);
    }
  }

  private refill(lane: Lane) {
    const bucket = this.lanes[lane], now = this.now();
    const seconds = Math.max(0, now - bucket.at) / 1000;
    bucket.at = Math.max(now, bucket.at);
    bucket.messages = Math.min(bucket.limit.burst, bucket.messages + seconds * bucket.limit.messages);
    bucket.bytes = Math.min(bucket.limit.capacity, bucket.bytes + seconds * bucket.limit.bytes);
    return bucket;
  }

  /** Milliseconds until a record of `size` may leave on `lane`; 0 when it may now. */
  wait(lane: Lane, size: number): number {
    const bucket = this.refill(lane);
    const messages = bucket.messages >= 1 ? 0 : (1 - bucket.messages) / bucket.limit.messages;
    const bytes = bucket.bytes >= size ? 0 : (size - bucket.bytes) / bucket.limit.bytes;
    return Math.ceil(Math.max(messages, bytes) * 1000);
  }

  spend(lane: Lane, size: number) {
    const bucket = this.refill(lane);
    bucket.messages -= 1;
    bucket.bytes -= size;
  }
}

export class RelayPump {
  readonly memory = new ReassemblyBudget();
  private readonly writer = new RelayWriter();
  private readonly wires = new Map<string, RelayWire>();
  private scheduled = false;
  private refill?: { at: number; timer: NodeJS.Timeout };
  /** Hears the size of every record in either direction, each of which the room counts. */
  carried?: (bytes: number) => void;

  /** `null` sends without pacing, for a carrier no room meters. */
  constructor(private readonly pace: RelayPace | null = new RelayPace()) {}

  /** The share of the room's rates to pace at, once the room said how it charges this socket. */
  setShare(share: number, admitted = 0) {
    this.pace?.setShare(share, admitted);
    this.wake();
  }

  add(wire: RelayWire) {
    const id = key(wire.id);
    if (this.wires.has(id)) throw new Error("duplicate-stream");
    this.wires.set(id, wire);
    this.writer.add(wire.stream);
  }

  closing(wire: RelayWire) {
    this.writer.close(wire.stream);
  }

  /** What every line together may still send from here now. What the other sides haven't confirmed may have left long ago. */
  get onTheWay() {
    let bytes = 0;
    for (const wire of this.wires.values()) bytes += wire.leaving + (wire.sink.onTheWay ?? 0);
    return bytes;
  }

  remove(wire: RelayWire) {
    this.wires.delete(key(wire.id));
    this.writer.remove(wire.stream);
    this.wake(); // A partial frame may have released reassembly memory.
  }

  private wakeAfter(ms: number) {
    const at = performance.now() + ms;
    if (this.refill && this.refill.at <= at) return;
    if (this.refill) clearTimeout(this.refill.timer);
    const timer = setTimeout(() => { this.refill = undefined; this.wake(); }, ms);
    timer.unref?.();
    this.refill = { at, timer };
  }

  wake() {
    if (this.scheduled || !this.wires.size) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  private pump() {
    let buffered = 0;
    for (const wire of this.wires.values()) {
      try {
        wire.prepare();
        buffered += wire.sink.bufferedAmount ?? 0;
      } catch {
        wire.destroy();
      }
    }
    // One record at a time. Yield before picking the next so a control
    // message never queues behind an entire encrypted snapshot.
    let packet;
    let wait = Infinity;
    const pace = this.pace;
    try {
      packet = this.writer.next(buffered, pace ? (lane, size) => {
        const ms = pace.wait(lane, size);
        if (ms > 0) wait = Math.min(wait, ms);
        return ms === 0;
      } : undefined);
    } catch {
      for (const w of this.wires.values()) if (!w.channel.active) w.destroy();
      return;
    }
    if (!packet) {
      if (wait !== Infinity) this.wakeAfter(wait);
      return;
    }
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    pace?.spend(view.getUint8(2) ? "control" : "bulk", packet.byteLength);
    this.carried?.(packet.byteLength);
    const wire = this.wires.get(key({ streamId: view.getBigUint64(4), generation: view.getUint32(12) }))!;
    try {
      wire.sink.send(packet);
      if (!wire.channel.active) wire.destroy();
    } catch {
      wire.destroy();
    }
    this.wake();
  }
}

export class RelayWire extends EventEmitter {
  readonly stream: RelayStream;
  private readonly queue: Record<Lane, Buffer[]> = { control: [], bulk: [] };
  private readonly pending: Record<Lane, number> = { control: 0, bulk: 0 };
  destroyed = false;
  writableEnded = false;
  private paused = false;
  private readonly lifetime: NodeJS.Timeout;

  constructor(
    private readonly pump: RelayPump,
    readonly id: StreamId,
    readonly channel: RelaySession,
    readonly sink: RecordSink,
    role: "controller" | "host",
    private readonly receive: (bytes: Uint8Array, lane: Lane) => void,
  ) {
    super();
    this.stream = new RelayStream(id, channel, role, pump.memory);
    pump.add(this);
    this.lifetime = setTimeout(() => this.destroy("lasted-a-day"), 86_400_000);
    this.lifetime.unref();
  }

  get writableLength() {
    return this.pending.control + this.pending.bulk + this.stream.queuedBytes("bulk") + this.stream.queuedBytes("control");
  }

  /** What waits here and may leave before the app confirms more. The rest waits for that app alone, however long it reads nothing. */
  get leaving() {
    let bytes = 0;
    for (const lane of ["control", "bulk"] as const) {
      const unsent = this.stream.unsent(lane), first = unsent || this.queue[lane][0]?.length;
      if (first && this.stream.fits(lane, first)) bytes += Math.min(unsent + this.pending[lane], WINDOW[lane] - this.stream.unconfirmed(lane));
    }
    return bytes;
  }

  /** What was handed to this and may not have arrived yet. */
  get onTheWay() { return this.writableLength + this.stream.unconfirmed("bulk"); }

  /** What is on its way from here on all lines that share this one's connection. */
  get shared() { return this.pump.onTheWay; }

  pauseBulk(value: boolean) {
    this.paused = value;
    if (!value) this.pump.wake();
  }

  packet(bytes: Uint8Array) {
    if (this.destroyed) return;
    this.pump.carried?.(bytes.byteLength);
    let frame: Uint8Array | null;
    try { frame = this.stream.receive(bytes); }
    catch { return this.destroy("damaged-record"); }
    try {
      if (!this.channel.active) return this.destroy();
      if (frame && !this.writableEnded) this.receive(frame, "control");
      this.pump.wake();
    } catch {
      this.destroy();
    }
  }

  write(bytes: Buffer) { this.enqueue("bulk", bytes); }
  writeControl(bytes: Buffer) { this.enqueue("control", bytes); }

  private enqueue(lane: Lane, bytes: Buffer) {
    if (this.destroyed || this.writableEnded) return;
    if (this.writableLength + bytes.length > 2 * MAX_BRIDGE_FRAME_BYTES ||
      this.queue[lane].length >= 2048) return this.destroy("too-much-waiting");
    this.queue[lane].push(bytes);
    this.pending[lane] += bytes.length;
    this.pump.wake();
  }

  prepare() {
    // Take at most one complete frame on each pass. A release wakes any
    // stream previously blocked by the shared 64 MiB allocation limit.
    if (!this.paused && !this.writableEnded) {
      const frame = this.stream.takeBulk();
      if (frame) {
        this.receive(frame, "bulk");
        this.pump.wake();
      }
    }
    if (this.destroyed) return;
    for (const lane of ["control", "bulk"] as const) {
      if (!this.stream.queuedBytes(lane) && this.queue[lane].length) {
        const next = this.queue[lane].shift()!;
        this.pending[lane] -= next.length;
        this.stream.queue(lane, next);
      }
    }
    if (this.writableEnded && !this.stream.queuedBytes("control")) {
      this.pump.closing(this);
    }
  }

  /** Discard unsent application data on access loss. Only the signed
   * terminal frame and authenticated close may still leave. */
  end(last?: Buffer) {
    if (this.writableEnded || this.destroyed) return;
    this.queue.bulk.length = this.queue.control.length = this.pending.bulk = this.pending.control = 0;
    this.stream.discardOutgoing();
    if (last) this.writeControl(last);
    this.writableEnded = true;
    this.pump.wake();
  }

  destroy(why?: StreamEnding) {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.lifetime);
    this.pump.remove(this);
    this.stream.abort();
    this.queue.bulk.length = this.queue.control.length = this.pending.bulk = this.pending.control = 0;
    this.sink.close(why);
    this.emit("close");
  }
}
