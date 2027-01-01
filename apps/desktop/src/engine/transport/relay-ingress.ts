// Explicit dev-only composition. The ordinary host and the SSH CLI never
// create this listener. No ambient credentials or network clients here.
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import type Database from "better-sqlite3";
import { MAX_REMOTE_INTRODUCTION_BYTES } from "@zeros/protocol/remote-pairing";
import { handshakeRecord, readHandshake } from "@zeros/protocol/relay/records";
import { offerRelay, signReply, verifyRelayRequest } from "@zeros/protocol/relay/replies";
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import type { HostControllers } from "../host/controllers";
import { reserveRelayGeneration } from "../host/host-db";
import { HostRelayAdmission } from "../host/relay-admission";
import { restoreRounds } from "../host/relay-routes";
import { encodeRemoteFrame } from "./remote-frames";
import { HostRelaySockets, type EngineStream, type RelayReceiver } from "./relay-sockets";
import { decodeRelayFrame, RELAY_SHARED_RATE_SHARE, RELAY_SPLIT_RATE_SHARE, RelayPump, RelayWire, requestLane } from "./relay-wire";
import type { ControllerListener, ControllerSessionHost } from "./remote-host";
import { isHostRelayEnvironment, type HostRelayEnvironment } from "@zeros/protocol/relay/environments";

interface Options {
  link?: import("./relay-child").RelayChildLink;
  environment?: HostRelayEnvironment;
  enabled: boolean;
  token: string;
  roomId: string;
  roomKey: string;
  invitationKey: Uint8Array;
  db: Database.Database;
  controllers: HostControllers;
  /** Where restore rounds are reported, by count only; the host's log by default. */
  log?: (line: string) => void;
}


function invalid(): never { throw new Error("invalid-relay-exchange"); }

export class RelayIngress implements ControllerListener {
  private readonly pump = new RelayPump();
  private many = false;
  private readonly admitted = new Map<RelayWire, string>();
  private keys?: RelayKeys;
  private sockets?: HostRelaySockets;
  private admission?: HostRelayAdmission;
  private running = false;
  private readonly pending = new Set<Promise<unknown>>();
  private sweep?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private host?: ControllerSessionHost;
  /** Ends the restore rounds of the current connection. */
  private recovery?: () => void;
  /** Whether the room of the current connection keeps recovery passes. */
  private recovers = false;

  constructor(private readonly options: Options) {}

  get localOptional() { return !!this.options.link; }
  get connected() { return !!this.sockets?.connected; }
  get authority() { return this.admission ?? invalid(); }

  async listen(host: ControllerSessionHost) {
    if (this.running || !this.options.enabled) invalid();
    const { environment = "dev", roomId, roomKey, token, db, controllers, invitationKey } = this.options;
    const { hostId, profileId, bootId, signer, now, runtimeDir } = host;
    this.host = host;
    if (!isHostRelayEnvironment(environment)) invalid();
    this.pump.carried = bytes => host.relayed?.(bytes);
    const room = { environment, roomId };
    this.keys = new RelayKeys(signer, room, time => reserveRelayGeneration(db, room, time));
    const broker = this.sockets = await HostRelaySockets.start({
      enabled: true, environment, token, roomId, roomKey, runtimeDir, link: this.options.link, accept: peer => this.accept(peer, host),
      slow: slow => host.relaySlow?.(slow),
      rates: (split, many) => {
        this.many = split && many;
        this.pump.setShare(split ? RELAY_SPLIT_RATE_SHARE : RELAY_SHARED_RATE_SHARE);
      },
      connected: room => this.recover(room),
    });
    this.admission = new HostRelayAdmission({
      enabled: true, environment, db, controllers, broker, now, roomId, signer, invitationKey,
      host: { hostId, profileId, bootId, hostKey: signer.publicKey },
      removed: controllerId => {
        for (const [socket, id] of this.admitted) if (id === controllerId) socket.destroy();
      },
    });
    this.running = true;
    let flushing = false, again = false;
    const flush = () => {
      if (!this.running || !broker.connected) return;
      // One pass can wait for its line's last word. Another device removed meanwhile comes right after.
      if (flushing) { again = true; return; }
      flushing = true;
      again = false;
      void this.track(this.authority.flush()).catch(() => undefined).finally(() => {
        flushing = false;
        if (again) flush();
      });
    };
    // A disconnected connector cannot acknowledge revocations. They
    // remain in host.db and are retried on publication and on later sweeps.
    this.unsubscribe = controllers.onChange(id => {
      // Let the already revoked session flush its signed terminal message before the room closes
      // its stream. With a room that serves many, the connector sees to that and to the limit,
      // which then counts from here. Without, the host bounds this flush.
      const closing = [...this.admitted].filter(([, owner]) => owner === id);
      if (this.many || !closing.length) flush();
      else for (const [socket] of closing) socket.once("close", flush);
    });
    this.sweep = setInterval(flush, 5_000);
    this.sweep.unref();
  }

  /** Called by the local owner after each connector attach. */
  async publish() {
    if (!this.running || !this.sockets || !this.keys || !this.host) invalid();
    const cert = this.keys.current(this.host.now());
    await this.track(this.sockets.publish(cert));
    await this.track(this.authority.flush());
    return cert;
  }

  async offer(
    principal: RemotePrincipal, transcript: string, { nonce, signature }: { nonce: string; signature: string }, current: () => boolean,
  ) {
    const { controllers } = this.options;
    const { controllerId, grantEpoch } = principal;
    const key = controllers.deviceKey(controllerId);
    const grant = controllers.grant(controllerId);
    const request = { controllerId, grantEpoch, nonce };
    const live = () => this.running && this.connected && current();
    if (!key || !grant || grant.epoch !== grantEpoch || !live() ||
        !verifyRelayRequest(key, transcript, request, signature)) invalid();
    const certificate = await this.publish();
    const passes = await this.authority.issueFor(grant, live);
    if (!live() || !this.host) invalid();
    return offerRelay(this.host.signer, transcript, { ...request, certificate, ...passes });
  }

  /**
   * A recovery pass for an admitted controller, or `current` for the one it
   * holds (`held`), while this host's room keeps them. The session asking has already proved the device key and grant;
   * both are checked again here, and before the pass is handed back.
   */
  async recoveryPass(principal: RemotePrincipal, current: () => boolean, held?: string) {
    const grant = this.options.controllers.grant(principal.controllerId);
    const live = () => this.running && this.connected && this.recovers && current();
    if (!grant || grant.epoch !== principal.grantEpoch || !live()) invalid();
    return this.track(this.authority.recoveryFor(grant, live, held));
  }

  /**
   * Each connection to a room that keeps recovery passes restores this
   * room's passes of earlier registrations, in the background: a round
   * never delays a stream. A full room stops a round; it resumes after a
   * growing wait while the same connection lasts.
   */
  private recover(room: { epoch: number; recovery: boolean }) {
    this.recovery?.();
    this.recovery = undefined;
    this.recovers = room.recovery;
    if (!room.recovery) return;
    const sockets = this.sockets;
    // Read only once a round runs, after `cancel` is set: the first runs after this turn.
    const live = () => this.running && this.recovery === cancel && this.sockets === sockets && !!sockets?.connected;
    const log = this.options.log ?? (line => process.stderr.write(line + "\n"));
    const cancel = restoreRounds(() => this.track(this.authority.restore(room.epoch, { live, log })), { live, log });
    this.recovery = cancel;
  }

  async stop() {
    this.running = false;
    this.recovers = false;
    this.recovery?.();
    this.recovery = undefined;
    clearInterval(this.sweep);
    this.unsubscribe?.();
    await this.sockets?.stop();
    while (this.pending.size) await Promise.allSettled(this.pending);
    this.admission = undefined;
    this.sockets = undefined;
    this.host = undefined;
    this.keys = undefined;
  }

  private async track<T>(job: Promise<T>) {
    this.pending.add(job);
    try { return await job; } finally { this.pending.delete(job); }
  }

  private tunnel(message: Uint8Array, now: number) {
    const keys = this.keys ?? invalid();
    const { generation } = keys.current(now);
    // Stream generation is assigned by the room and is unrelated to key
    // rotation. Only a successful NK read selects a key generation.
    try {
      return { generation, ...keys.accept(generation, message, now) };
    } catch {
      const previous = keys.previousGeneration ?? invalid();
      return { generation: previous, ...keys.accept(previous, message, now) };
    }
  }

  private accept(peer: EngineStream, host: ControllerSessionHost): RelayReceiver {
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
      // authenticate waits for the room's admission. Pending handshakes buy no extra packets.
      this.admitted.set(socket, principal.controllerId);
      if (this.many) this.pump.setShare(RELAY_SPLIT_RATE_SHARE, this.admitted.size);
      socket.once("close", () => {
        this.admitted.delete(socket);
        if (this.many) this.pump.setShare(RELAY_SPLIT_RATE_SHARE, this.admitted.size);
      });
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
