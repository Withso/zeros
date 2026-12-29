// Node's inherited fork channel (advanced serialization). No public pipe
// name, TCP listener, or secret in argv. Each stream still performs the
// normal connector handshake and carries the same bounded opaque records.
import type { ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { z } from "zod";
import { MAX_PACKET, MAX_QUEUED, relayChannels } from "./relay-link";

const kind = z.enum(["relay.sock", "relay-control.sock"]);
type Name = z.infer<typeof kind>;
type Listener = (name: Name, stream: Duplex) => void;
const envelope = z.strictObject({
  channel: z.literal("zeros-relay"),
  id: z.uint32().positive(),
  part: z.union([kind, z.null(), z.instanceof(Buffer).refine(b => b.length > 0 && b.length <= MAX_PACKET + 4)]),
});
type Part = z.infer<typeof envelope>["part"];

export class RelayChildLink {
  private readonly streams = new Map<number, Duplex>();
  private next = 0;
  private stopped = false;
  private listener?: Listener;
  private readonly send: (message: z.infer<typeof envelope>, done: (error: Error | null) => void) => boolean;
  private readonly cleanup: () => void;

  constructor(scope: ChildProcess | NodeJS.Process) {
    if (!scope.connected || !scope.send) throw new Error("missing-relay-channel");
    this.send = scope.send.bind(scope);
    scope.on("message", this.receive);
    scope.once("disconnect", this.close);
    this.cleanup = () => {
      scope.off("message", this.receive);
      scope.off("disconnect", this.close);
    };
  }

  listen(listener: Listener) {
    if (this.stopped || this.listener || this.next) throw new Error("invalid-relay-channel");
    this.listener = listener;
  }

  open(name: Name, connected: (socket: Duplex) => void): Duplex {
    if (this.stopped || this.listener || this.streams.size >= relayChannels(true) || this.next >= 0xffffffff)
      throw new Error("invalid-relay-channel");
    const id = ++this.next;
    const socket = this.make(id);
    this.write(id, name, error => {
      if (error) socket.destroy();
      else if (!socket.destroyed) {
        try { connected(socket); } catch { socket.destroy(); }
      }
    });
    return socket;
  }

  private write(id: number, part: Part, done: (error: Error | null) => void) {
    if (!this.stopped) {
      try {
        this.send({ channel: "zeros-relay", id, part }, done);
        return;
      } catch { this.close(); }
    }
    done(new Error("closed-relay-channel"));
  }

  private make(id: number): Duplex {
    const stream = new Duplex({
      read() { /* pushed on IPC delivery */ },
      write: (part: Buffer, _encoding, done) => this.write(id, part, done),
      destroy: (error, done) => {
        if (this.streams.delete(id)) this.write(id, null, () => {});
        done(error);
      },
    });
    stream.once("finish", () => stream.destroy());
    stream.on("error", () => stream.destroy());
    this.streams.set(id, stream);
    return stream;
  }

  private receive = (message: unknown) => {
    if (!message || typeof message !== "object" || !("channel" in message) || message.channel !== "zeros-relay") return;
    const parsed = envelope.safeParse(message);
    if (!parsed.success) return this.close();
    const { id, part } = parsed.data;
    if (typeof part === "string") {
      if (!this.listener || id <= this.next || this.streams.size >= relayChannels(true)) return this.close();
      this.next = id;
      this.listener(part, this.make(id));
      return;
    }
    const socket = this.streams.get(id);
    // In-flight data and simultaneous closes may cross a local destroy.
    if (!socket) return;
    if (part === null) {
      this.streams.delete(id);
      socket.destroy();
    } else if (socket.readableLength + part.length > MAX_QUEUED) socket.destroy();
    else socket.push(part);
  };

  close = () => {
    if (this.stopped) return;
    this.stopped = true;
    this.cleanup();
    for (const socket of this.streams.values()) socket.destroy();
    this.streams.clear();
  };
}
