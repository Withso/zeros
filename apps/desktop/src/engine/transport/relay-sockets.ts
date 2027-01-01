import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { createServer, type Server } from "node:net";
import { encoded, randomToken, signedBytes, validSignature, type RelayCertificate } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import type { RelayChildLink } from "./relay-child";
import { preparePrivateSocket, assertPrivateSocket } from "./remote-host";
import {
  connectorReply, controlHello, dataHello, relayChannels, relayRequestLimit, relayStreams, keyOf, localFrames, packetRoute, records, RelayRestoreRefused, RelayPassLimit, type HeldPair,
  sendLocal, sendPacket, streamInfo, type StreamInfo,
} from "./relay-link";
import { type HostRelayEnvironment } from "@zeros/protocol/relay/environments";

export interface EngineStream {
  readonly info: Readonly<StreamInfo>;
  readonly closed: boolean;
  readonly bufferedAmount?: number;
  /** Bytes that were sent and haven't left this computer yet, as far as its connector knows. */
  readonly onTheWay?: number;
  send(packet: Uint8Array): void;
  /** After verifying the device or invitation. Only pairing in a larger room also returns its live pass count. */
  promote(stage: "pairing-verified" | "admitted"): Promise<number | void>;
  close(): void;
}
export interface RelayReceiver {
  drain?(): void;
  packet(packet: Uint8Array): void;
  closed(): void;
}
export interface HostLinkOptions {
  environment?: HostRelayEnvironment;
  enabled: boolean;
  runtimeDir: string;
  link?: RelayChildLink;
  token: string;
  roomId: string;
  roomKey: string;
  accept(peer: EngineStream): RelayReceiver;
  /** Each connector run: whether the room charges this host socket only for its own records. */
  rates?(split: boolean, many: boolean): void;
  slow?(slow: boolean): void;
  /** Each connector run: the registration's epoch, and whether its room keeps recovery passes. */
  connected?(room: { epoch: number; recovery: boolean }): void;
}
type Answer = { pass?: Pass; pair?: { session: Pass; reentry: Pass }; livePasses?: number };
type Question = {
  resolve(answer: Answer): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
};
const offline = () => new Error("relay-connector-offline");
const matches = (a: string, b: string) => timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Owned by the running host profile. No network imports or outbound connections. */
export class HostRelaySockets {
  private readonly listeners: Server[] = [];
  private readonly sockets = new Set<Duplex>();
  private readonly streams = new Map<string, { socket: Duplex; info: StreamInfo; arrived(records: number): void }>();
  private readonly questions = new Map<string, Question>();
  private control?: { socket: Duplex; dataToken: string; epoch: number; recovery: boolean; many: boolean; manyPasses: boolean };
  private running = false;
  private constructor(private readonly options: HostLinkOptions) {}

  static async start(options: HostLinkOptions) {
    if (options.enabled !== true || !encoded(32).safeParse(options.token).success ||
      !encoded(16).safeParse(options.roomId).success || !encoded(32).safeParse(options.roomKey).success)
      throw offline();
    const instance = new HostRelaySockets({ ...options });
    try {
      if (options.link) options.link.listen((name, socket) => instance.accept(name, socket));
      else {
        await instance.listen("relay.sock");
        await instance.listen("relay-control.sock");
      }
      instance.running = true;
      return instance;
    } catch (error) {
      await instance.stop();
      throw error;
    }
  }

  get connected() { return !!this.control && !this.control.socket.destroyed; }

  private accept(name: string, socket: Duplex) {
    if (!this.running || this.sockets.size >= relayChannels(!!this.control?.many)) return socket.destroy();
    this.sockets.add(socket);
    const deadline = setTimeout(() => socket.destroy(), 5_000);
    socket.once("close", () => {
      clearTimeout(deadline);
      this.sockets.delete(socket);
      if (this.control?.socket === socket) this.disconnect();
    });
    if (name === "relay-control.sock") this.acceptControl(socket, deadline);
    else this.acceptData(socket, deadline);
  }

  private async listen(name: string) {
    const location = preparePrivateSocket(this.options.runtimeDir, "remote", name, name);
    const server = createServer(socket => this.accept(name, socket));

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(location.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.listeners.push(server);
    assertPrivateSocket(location, name);
  }

  private acceptControl(socket: Duplex, deadline: NodeJS.Timeout) {
    localFrames(socket, value => {
      if (this.control?.socket !== socket) {
        const hello = controlHello.parse(value);
        if (this.control || !this.running || hello.roomId !== this.options.roomId || !matches(hello.token, this.options.token))
          throw offline();
        clearTimeout(deadline);
        // New on every connector run. Data sockets from a previous run cannot attach.
        const dataToken = randomToken(32);
        const recovery = hello.features?.includes("recovery") ?? false;
        const many = hello.features?.includes("many") ?? false;
        this.control = { socket, dataToken, epoch: hello.epoch, recovery, many, manyPasses: !!hello.features?.includes("many-passes") };
        this.options.slow?.(hello.slow === true);
        this.options.rates?.(hello.rates === "split", many);
        sendLocal(socket, { kind: "connected", token: dataToken });
        this.options.connected?.({ epoch: hello.epoch, recovery });
        return;
      }
      const reply = connectorReply.parse(value);
      if (reply.kind === "pace") return this.options.slow?.(reply.slow);
      if (reply.kind === "arrived") return this.streams.get(keyOf(reply))?.arrived(reply.records);
      const question = this.questions.get(reply.id);
      if (!question) throw offline();
      this.questions.delete(reply.id);
      clearTimeout(question.timer);
      if (reply.kind === "pass-limit") question.reject(this.control.manyPasses ? new RelayPassLimit() : offline());
      else if (reply.kind === "refused") question.reject(reply.reason ? new RelayRestoreRefused(reply.reason) : offline());
      else question.resolve(reply);
    });
  }

  private acceptData(socket: Duplex, deadline: NodeJS.Timeout) {
    let info: StreamInfo | undefined;
    let handler: RelayReceiver | undefined;
    const control = this.control;
    if (!control || control.socket.destroyed) return socket.destroy();
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      if (info && this.streams.get(keyOf(info))?.socket === socket) this.streams.delete(keyOf(info));
      handler?.closed();
    });
    const consume = records(socket, packet => {
      // This side has ended. A device writes on until the connector reads that, and destroying the
      // socket for it would break the connector's side with the last records still unsent there.
      if (info && socket.writableEnded) return;
      if (!info) {
        if (packet.length > 512 || control !== this.control || control.socket.destroyed) throw offline();
        const { kind: _kind, token, ...metadata } = dataHello.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(packet)));
        const key = keyOf(metadata);
        if (!matches(token, control.dataToken) || this.streams.has(key)) throw offline();
        // A room can replace a session before its old socket has emitted close.
        for (const [id, prior] of this.streams) {
          if (prior.info.passId !== metadata.passId) continue;
          if (metadata.scope !== "session" || prior.info.scope !== "session" || prior.info.generation >= metadata.generation)
            throw offline();
          this.streams.delete(id);
          prior.socket.destroy();
        }
        if (this.streams.size >= relayStreams(control.many)) throw offline();
        clearTimeout(deadline);
        const route = Object.freeze(streamInfo.parse(metadata));
        info = route;
        const sent: number[] = [];
        let onTheWay = 0;
        this.streams.set(key, { socket, info: route, arrived: count => { for (const bytes of sent.splice(0, count)) onTheWay -= bytes; } });
        let promoted = false;
        handler = this.options.accept({
          info: route,
          get bufferedAmount() { return socket.writableLength; },
          get onTheWay() { return onTheWay; },
          get closed() { return socket.destroyed || socket.writableEnded; },
          // Budget spans all sockets, including writes smaller than each
          // socket's high-water mark. Wake the pump on every completion.
          send: bytes => {
            sendPacket(socket, route, bytes, () => handler?.drain?.());
            sent.push(bytes.byteLength);
            onTheWay += bytes.byteLength;
          },
          promote: async stage => {
            if (socket.destroyed || socket.writableEnded || this.control !== control || promoted ||
              (stage === "pairing-verified" ? route.scope !== "pairing" : route.scope !== "session")) throw offline();
            if (this.questions.size >= relayRequestLimit(control.manyPasses, false)) throw offline();
            promoted = true;
            const answer = await this.ask({ kind: stage, stream: route.stream, generation: route.generation });
            if (socket.destroyed || socket.writableEnded || this.control !== control) throw offline();
            if (stage === "pairing-verified" && control.manyPasses) return answer.livePasses;
          },
          close: () => socket.end(),
        });
        return;
      }
      if (!handler || control !== this.control || keyOf(packetRoute(packet)) !== keyOf(info)) throw offline();
      handler.packet(packet);
    });
    socket.on("data", consume);
  }

  private async ask(command: { kind: string; [key: string]: unknown }) {
    const c = this.control;
    if (!c || c.socket.destroyed || this.questions.size >= relayRequestLimit(c.manyPasses, command.kind === "revoke")) throw offline();
    const id = randomUUID();
    return new Promise<Answer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.questions.delete(id);
        reject(offline());
      }, 5_000);
      this.questions.set(id, { resolve, reject, timer });
      try {
        sendLocal(c.socket, { ...command, id });
      } catch {
        c.socket.destroy();
      }
    });
  }

  async issue(scope: Pass["scope"], until?: number): Promise<Pass> {
    const control = this.control;
    const { pass } = await this.ask({ kind: "issue", scope, until });
    if (!pass || !control || this.control !== control || pass.scope !== scope || pass.epoch !== control.epoch ||
      pass.roomId !== this.options.roomId || pass.exp <= Date.now() || (until !== undefined && pass.exp > until)) throw offline();
    const { signature, ...body } = pass;
    if (!validSignature(this.options.roomKey, signedBytes("room-pass", body), signature)) throw offline();
    return pass;
  }

  /** Reconstruct the pair already in use, without publishing or extending either pass. */
  async keep(held: HeldPair) {
    const control = this.control;
    if (!control?.manyPasses) throw offline();
    const { pair } = await this.ask({ kind: "keep", pair: held });
    if (this.control !== control || !pair) throw offline();
    for (const scope of ["session", "reentry"] as const) {
      const { signature, ...body } = pair[scope];
      if (body.scope !== scope || body.roomId !== this.options.roomId || body.epoch !== control.epoch ||
        body.passId !== held[scope].passId || body.exp !== held[scope].exp || body.exp <= Date.now() ||
        !validSignature(this.options.roomKey, signedBytes("room-pass", body), signature)) throw offline();
    }
    return pair;
  }

  async revoke(passId: string) {
    await this.ask({ kind: "revoke", passId });
  }

  /**
   * Brings a recovery pass of an earlier registration into this one. Throws
   * RelayRestoreRefused when the room names why it won't, and the offline
   * error when no room that keeps recovery passes is connected.
   */
  async restore(pass: { passId: string; epoch: number; exp: number }) {
    const control = this.control;
    if (!control?.recovery || pass.epoch === control.epoch) throw offline();
    await this.ask({ kind: "restore", passId: pass.passId, epoch: pass.epoch, exp: pass.exp });
    if (this.control !== control) throw offline();
  }

  async publish(certificate: RelayCertificate) {
    if (certificate.roomId !== this.options.roomId || certificate.environment !== (this.options.environment ?? "dev")) throw offline();
    await this.ask({ kind: "certificate", certificate });
  }

  private disconnect() {
    this.control = undefined;
    this.options.slow?.(false);
    for (const request of this.questions.values()) {
      clearTimeout(request.timer);
      request.reject(offline());
    }
    this.questions.clear();
    for (const socket of this.sockets) socket.destroy();
  }

  async stop() {
    this.running = false;
    this.disconnect();
    this.options.link?.close();
    await Promise.all(this.listeners.splice(0).map(s => new Promise<void>(resolve => s.close(() => resolve()))));
  }
}
