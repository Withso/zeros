// Explicit dev-only composition. The ordinary host and the SSH CLI never
// create this listener. No ambient credentials or network clients here.
import type Database from "better-sqlite3";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { MAX_REMOTE_INTRODUCTION_BYTES, type RemoteAccessEndedReason, type RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { handshakeRecord, readHandshake } from "@zeros/protocol/relay/records";
import { signReply, type SignedReply } from "@zeros/protocol/relay/replies";
import type { RelayKeys } from "@zeros/protocol/relay/rotation";
import type { HostControllers } from "../host/controllers";
import { HostRelayAdmission } from "../host/relay-admission";
import { encodeRemoteFrame } from "./remote-frames";
import { HostRelaySockets, type EngineStream, type RelayReceiver } from "./relay-sockets";
import { decodeRelayFrame, RelayPump, RelayWire, requestLane } from "./relay-wire";

interface Host {
  hostId: string;
  profileId: string;
  bootId: string;
  runtimeDir: string;
  signer: RemoteDeviceSigner;
  now(): number;
  admitted(
    socket: RelayWire, principal: RemotePrincipal, end: (reason: RemoteAccessEndedReason) => SignedReply,
  ): (frame: unknown) => void;
}

interface Options {
  enabled: boolean;
  token: string;
  roomId: string;
  roomKey: string;
  keys: RelayKeys;
  invitationKey: Uint8Array;
  db: Database.Database;
  controllers: HostControllers;
}

function invalid(): never { throw new Error("invalid-relay-exchange"); }

export class RelayIngress {
  private readonly pump = new RelayPump();
  private readonly admitted = new Map<RelayWire, string>();
  private sockets?: HostRelaySockets;
  private admission?: HostRelayAdmission;
  private running = false;
  private readonly pending = new Set<Promise<unknown>>();
  private sweep?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private host?: Host;

  constructor(private readonly options: Options) {}

  get connected() { return !!this.sockets?.connected; }
  get authority() { return this.admission ?? invalid(); }

  async listen(host: Host) {
    if (this.running || !this.options.enabled) invalid();
    const { roomId, roomKey, token, db, controllers, invitationKey } = this.options;
    const { hostId, profileId, bootId, signer, now, runtimeDir } = host;
    this.host = host;
    const broker = this.sockets = await HostRelaySockets.start({
      enabled: true, token, roomId, roomKey, runtimeDir, accept: peer => this.accept(peer, host),
    });
    this.admission = new HostRelayAdmission({
      enabled: true, db, controllers, broker, now, roomId, signer, invitationKey,
      host: { hostId, profileId, bootId, hostKey: signer.publicKey },
      removed: controllerId => {
        for (const [socket, id] of this.admitted) if (id === controllerId) socket.destroy();
      },
    });
    this.running = true;
    let flushing = false;
    const flush = () => {
      if (!this.running || !broker.connected || flushing) return;
      flushing = true;
      void this.track(this.authority.flush()).catch(() => undefined).finally(() => { flushing = false; });
    };
    // A disconnected connector cannot acknowledge revocations. They
    // remain in host.db and are retried on publication and on later sweeps.
    this.unsubscribe = controllers.onChange(id => {
      // Let the already revoked session flush its signed terminal message
      // before the room closes its stream. The host bounds this flush.
      const closing = [...this.admitted].filter(([, owner]) => owner === id);
      if (!closing.length) flush();
      else for (const [socket] of closing) socket.once("close", flush);
    });
    this.sweep = setInterval(flush, 5_000);
    this.sweep.unref();
  }

  /** Called by the local owner after each connector attach. */
  async publish() {
    if (!this.running || !this.sockets || !this.host) invalid();
    const cert = this.options.keys.current(this.host.now());
    await this.track(this.sockets.publish(cert));
    await this.track(this.authority.flush());
    return cert;
  }

  async stop() {
    this.running = false;
    clearInterval(this.sweep);
    this.unsubscribe?.();
    await this.sockets?.stop();
    while (this.pending.size) await Promise.allSettled(this.pending);
    this.admission = undefined;
    this.sockets = undefined;
    this.host = undefined;
  }

  private async track<T>(job: Promise<T>) {
    this.pending.add(job);
    try { return await job; } finally { this.pending.delete(job); }
  }

  private tunnel(message: Uint8Array, now: number) {
    const { keys } = this.options;
    const { generation } = keys.current(now);
    // Stream generation is assigned by the room and is unrelated to key
    // rotation. Only a successful NK read selects a key generation.
    try {
      return { generation, ...keys.accept(generation, message, now) };
    } catch {
      if (generation <= 1) invalid();
      return { generation: generation - 1, ...keys.accept(generation - 1, message, now) };
    }
  }

  private accept(peer: EngineStream, host: Host): RelayReceiver {
    if (!this.running) invalid();
    const id = { streamId: Buffer.from(peer.info.stream, "base64url").readBigUInt64BE(), generation: peer.info.generation };
    let wire: RelayWire | undefined;
    let exchange: ReturnType<HostRelayAdmission["open"]> | undefined;
    let state: "intro" | "challenge" | "busy" | "offered" | "live" = "intro";
    let decide: ((frame: unknown) => void) | undefined;
    let dispatch: ((frame: unknown) => void) | undefined;
    const fail = () => { if (wire) wire.destroy(); else peer.close(); };
    let deadline = setTimeout(fail, 15_000);
    deadline.unref();
    let stopped = false;
    const closed = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(deadline);
      exchange?.close();
      wire?.destroy();
    };

    const authenticate = async (socket: RelayWire, input: unknown) => {
      const result = await exchange!.authenticate(input);
      result.current();
      if (!this.running || socket.destroyed) invalid();
      clearTimeout(deadline);
      if (result.kind === "offer") {
        state = "offered";
        decide = result.decide;
        socket.writeControl(encodeRemoteFrame(result.reply));
        deadline = setTimeout(fail, 6 * 60_000);
        deadline.unref();
        const verdict = await result.verdict();
        verdict.current();
        socket.end(encodeRemoteFrame(verdict.reply));
        return;
      }
      if (!("session" in result) || !result.session) {
        socket.end(encodeRemoteFrame(result.reply));
        return;
      }
      const { principal, transcript } = result.session;
      dispatch = host.admitted(socket, principal, reason =>
        signReply(host.signer, transcript, { type: "access-ended", reason }));
      this.admitted.set(socket, principal.controllerId);
      socket.once("close", () => this.admitted.delete(socket));
      socket.writeControl(encodeRemoteFrame(result.reply));
      socket.stream.admit();
      state = "live";
    };

    const receive = (bytes: Uint8Array, lane: "control" | "bulk") => {
      if (!this.running || !wire || !exchange || peer.closed) invalid();
      if (state !== "live" && (lane !== "control" || bytes.length > MAX_REMOTE_INTRODUCTION_BYTES + 4)) invalid();
      const frame = decodeRelayFrame(bytes);
      switch (state) {
        case "intro": {
          const challenge = exchange.introduce(frame);
          if (!challenge) invalid();
          wire.writeControl(encodeRemoteFrame(challenge));
          state = "challenge";
          return;
        }
        case "challenge":
          state = "busy";
          void this.track(authenticate(wire, frame)).catch(fail);
          return;
        case "offered":
          decide!(frame);
          return;
        case "live":
          if (requestLane(frame) !== lane) invalid();
          dispatch!(frame);
          return;
        default: invalid();
      }
    };

    return {
      packet: data => {
        if (!this.running || peer.closed) invalid();
        if (wire) return wire.packet(data);
        const tunnel = this.tunnel(readHandshake(id, data), host.now());
        wire = new RelayWire(this.pump, id, tunnel.session, peer, "host", receive);
        wire.once("close", closed);
        exchange = this.authority.open(tunnel.session, tunnel.generation, peer);
        peer.send(handshakeRecord(id, tunnel.message));
      },
      closed,
      drain: () => this.pump.wake(),
    };
  }
}
