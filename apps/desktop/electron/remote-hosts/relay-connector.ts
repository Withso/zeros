// Development connector for the internal host and tests. No Electron startup path imports it.
// The host engine owns the device and Noise keys. This process knows only
// the room signing key, connector token and opaque routing metadata.
import { relayEndpoint, relayHeaders, type TestRelayTarget } from "./relay-target";
import { WebSocket } from "ws";
import { setTimeout as sleep } from "node:timers/promises";
import type { Duplex } from "node:stream";
import { RelayPace, RELAY_SPLIT_RATE_SHARE } from "../../src/engine/transport/relay-wire";
import type { RelayChildLink } from "../../src/engine/transport/relay-child";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { PassPublisher, type Pass } from "@zeros/protocol/relay/passes";
import { encoded, randomToken } from "@zeros/protocol/relay/credentials";
import {
  engineCommand, keyOf, localFrames, MAX_PACKET, MAX_QUEUED, openPrivateLink, packetRoute, records,
  HOST_RELAY_FEATURES, relayRequestLimit, relayStreams, roomNotice, sendLocal, sendPacket, type StreamInfo,
} from "../../src/engine/transport/relay-link";

export interface DevConnectorOptions extends TestRelayTarget {
  enabled: boolean;
  runtimeDir: string;
  link?: RelayChildLink;
  token: string;
  roomId: string;
  slot: string;
  roomKey: RemoteDeviceSigner;
  signal: AbortSignal;
}
const unavailable = () => new Error("relay-unavailable");
/** After so many bytes the Relay is asked whether it has them. */
const ASK_AFTER = 16 * 1024;
/** A line that ends has this long for what the engine already sent, its last word included. Then it is cut. */
const LAST_RECORDS_MS = 2_000;

/**
 * The Relay answered the host's connection with an HTTP status instead of
 * opening it. `skewMs` is this computer's clock minus the Relay's `Date`
 * header, when it sent one; the header has whole seconds only.
 */
export class RelayRefusedError extends Error {
  constructor(readonly status: number, readonly notice: string | undefined, readonly skewMs: number | undefined) {
    super("relay-refused");
  }
}

function refusalOf(status: number | undefined, notice: unknown, date: unknown) {
  const relayTime = typeof date === "string" ? Date.parse(date) : NaN;
  const known = typeof notice === "string" && /^[a-z-]{1,32}$/.test(notice) ? notice : undefined;
  return new RelayRefusedError(status ?? 0, known, Number.isFinite(relayTime) ? Date.now() - relayTime : undefined);
}

function endpoint(options: DevConnectorOptions) {
  if (options.enabled !== true || options.signal.aborted ||
      !encoded(32).safeParse(options.token).success ||
      !encoded(16).safeParse(options.roomId).success || !encoded(16).safeParse(options.slot).success)
    throw unavailable();
  return relayEndpoint(options);
}

/** Only a ticket minted for this room and its public key can register it. */
export async function registerDevRoom(options: DevConnectorOptions, ticket: string, expiresAt?: number) {
  const target = endpoint(options);
  const [version, environment, , id, key, slot] = ticket.split(".");
  if (version !== "v1" || environment !== target.environment || id !== options.roomId || key !== options.roomKey.publicKey ||
    slot !== options.slot || ticket.length > 1024 || !/^[A-Za-z0-9._-]+$/.test(ticket)) throw unavailable();
  const proof = options.roomKey.sign(Buffer.from("zeros.relay.v1/host-register\0" + ticket));
  const headers = relayHeaders(options, "/register", { Authorization: "Bearer " + ticket, "X-Zeros-Room-Proof": proof });
  for (const pause of [0, 500, 1500]) {
    if (pause && (expiresAt === undefined || Date.now() + pause >= expiresAt)) break;
    if (pause) await sleep(pause, undefined, { signal: options.signal });
    if (options.signal.aborted || (expiresAt !== undefined && Date.now() >= expiresAt)) break;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(5000)]);
    let response: Response;
    try {
      response = await fetch(target.origin + "/register", { method: "POST", redirect: "manual", signal, headers });
    } catch (error) {
      if (options.signal.aborted || (!(error instanceof TypeError) && !signal.aborted)) throw error;
      continue;
    }
    await response.body?.cancel().catch(() => {});
    if (response.status === 201 || response.status === 204) return;
    if (response.status !== 503) break;
  }
  throw unavailable();
}

type Reply = { id: string; pass?: Pass };
function completion() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type Link = {
  info: StreamInfo;
  socket: Duplex;
  first?: Buffer;
  attached: boolean;
  admitted?: boolean;
  queued: Write[];
  queuedBytes: number;
  /** `close`: the engine's close record came. `ending`: its socket closed too, and only the queue still leaves. */
  final?: "close" | "ending";
  /** The end of its pass, which would cut this line in the Relay. It waits for the last records. */
  revocation?: string;
  limit?: NodeJS.Timeout;
};
type Write = { value: string | Buffer; link?: Link; bytes: number; lane: "control" | "bulk"; first?: boolean };

const endedNotice = ({ stream, generation }: StreamInfo) => JSON.stringify({ kind: "ended", stream, generation });

/** One connector run. Closing either side ends every associated stream.
 * The supervisor must explicitly authorize a fresh run after any failure. */
export class RelayConnector {
  private many = false;
  private manyPasses = false;
  private pace?: RelayPace;
  private admitted = 0;
  private controlTurns = 0;
  private readonly waiting = { control: new Set<Write>(), bulk: new Set<Write>() };
  private waitingBytes = 0;
  private resume?: NodeJS.Timeout;
  private readonly links = new Map<string, Link>();
  private readonly replies = new Map<string, { command: string; waiting: Reply[] }>();
  private control?: Duplex;
  private session?: string;
  private pendingPace?: { kind: "pace"; slow: boolean; resetIn?: number };
  private publisher?: PassPublisher;
  private heartbeat?: NodeJS.Timeout;
  private missed = 0;
  /** What went out since the Relay was last asked, in records of each stream, and what each earlier question was about. */
  private unasked = { bytes: 0, records: new Map<Link, number>() };
  private readonly asked: Map<Link, number>[] = [];
  private stopped = false;
  private refusal?: RelayRefusedError;
  private readonly ws: WebSocket;
  private readonly ready = completion();
  private readonly finished = completion();
  readonly ended = this.finished.promise;

  private constructor(private readonly options: DevConnectorOptions) {
    const address = endpoint(options);
    const { roomId, slot, roomKey, signal } = options;
    const at = Date.now();
    const nonce = randomToken(16);
    const signature = roomKey.sign(Buffer.from(["zeros.relay.v1/host", address.environment, roomId, slot, nonce, at].join("\0")));
    const proof = Buffer.from(JSON.stringify({ roomId, slot, nonce, at, signature })).toString("base64url");
    const ws = new WebSocket(address.origin.replace(/^http/, "ws") + "/host", {
      headers: relayHeaders(options, "/host", { Authorization: "Bearer " + proof, ...HOST_RELAY_FEATURES }), perMessageDeflate: false, followRedirects: false,
      maxPayload: MAX_PACKET, handshakeTimeout: 5_000,
    });
    this.ws = ws;
    const deadline = setTimeout(this.stop, 6_000);
    ws.on("error", this.stop);
    ws.once("unexpected-response", (_request, response) => {
      this.refusal = refusalOf(response.statusCode, response.headers["x-relay-notice"], response.headers.date);
      response.destroy();
      this.stop();
    });
    ws.once("close", () => {
      clearTimeout(deadline);
      this.stop();
      this.finished.resolve();
    });
    ws.on("message", (data, binary) => {
      if (this.stopped) return;
      try {
        if (!Buffer.isBuffer(data)) throw unavailable();
        if (binary) {
          const route = packetRoute(data);
          const link = this.links.get(keyOf(route));
          if (link) {
            if (!link.attached) {
              // Only NK message one may precede connection to the engine.
              if (link.first || data.length !== 72 || data[1] !== 0) link.socket.destroy();
              else link.first = data;
            } else {
              try { sendPacket(link.socket, route, data); } catch { link.socket.destroy(); }
            }
          }
        } else {
          if (data.length > 1024) throw unavailable();
          this.notice(new TextDecoder("utf-8", { fatal: true }).decode(data), deadline);
        }
      } catch {
        this.stop();
      }
    });
    signal.addEventListener("abort", this.stop, { once: true });
    if (signal.aborted) this.stop();
  }

  static async connect(options: DevConnectorOptions) {
    const connector = new RelayConnector({ ...options });
    await connector.ready.promise;
    return connector;
  }

  readonly stop = () => {
    if (this.stopped) return;
    this.stopped = true;
    this.options.signal.removeEventListener("abort", this.stop);
    clearInterval(this.heartbeat);
    clearTimeout(this.resume);
    this.waiting.control.clear();
    this.waiting.bulk.clear();
    this.waitingBytes = 0;
    this.ready.reject(this.refusal ?? unavailable());
    this.control?.destroy();
    for (const { socket, limit } of this.links.values()) {
      clearTimeout(limit);
      socket.destroy();
    }
    this.links.clear();
    this.replies.clear();
    this.ws.terminate();
  };

  private send(value: string | Buffer, link?: Link, first = false) {
    if (this.stopped || this.ws.readyState !== WebSocket.OPEN ||
      this.ws.bufferedAmount + this.waitingBytes > relayStreams(this.many) * MAX_QUEUED) return this.stop();
    if (!this.pace) return this.put(value, link);
    this.enqueue(value, link, first);
    this.flush();
  }

  // A stream is read on while its records wait, up to its own limit in `attach`. A paused one
  // would lose what it hasn't read when the engine closes it, its last word included.
  private enqueue(value: string | Buffer, link?: Link, first = false) {
    const item: Write = { value, link, bytes: Buffer.byteLength(value), lane: typeof value === "string" || value[2] ? "control" : "bulk", first };
    this.waitingBytes += item.bytes;
    // Only the first record of a stream competes for either lane. One local
    // read can contain several, and a control record must not overtake its own data.
    if (link) {
      link.queuedBytes += item.bytes;
      if (link.queued.push(item) > 1) return;
    }
    this.waiting[item.lane].add(item);
  }

  private put(value: string | Buffer, link?: Link) {
    this.ws.send(value);
    if (!link || typeof value === "string") return;
    this.unasked.records.set(link, (this.unasked.records.get(link) ?? 0) + 1);
    this.unasked.bytes += value.length;
    if (this.unasked.bytes >= ASK_AFTER) this.ask();
  }

  /** The Relay answers a ping in its turn and doesn't count it. By then it has all that went out before, so none of that is still in this computer's upload. */
  private ask() {
    this.asked.push(this.unasked.records);
    this.unasked = { bytes: 0, records: new Map() };
    this.ws.send("ping");
  }

  private answered(records: Map<Link, number>) {
    this.missed = 0;
    for (const [link, count] of records) if (this.links.get(keyOf(link.info)) === link)
      sendLocal(this.control!, { kind: "arrived", stream: link.info.stream, generation: link.info.generation, records: count });
  }

  // Only the connector sees the whole socket. Commands and handshakes spend the
  // same control allowance as the engine's records. What ends a line goes first, then existing sessions.
  private flush() {
    clearTimeout(this.resume);
    const pace = this.pace;
    if (!pace || this.stopped) return;
    for (;;) {
      let wait = Infinity;
      for (const lane of ["control", "bulk"] as const) {
        const queue = [...this.waiting[lane]];
        // Even under sustained upload credits, every fourth control record
        // goes to the oldest waiter, including commands and new handshakes.
        const oldestFirst = lane === "control" && this.controlTurns === 3;
        const next = queue.find(item => item.first || item.link?.final) ??
          (oldestFirst ? undefined : queue.find(item => item.link?.admitted)) ?? queue[0];
        if (!next) continue;
        const delay = pace.wait(lane, next.bytes);
        if (delay) { wait = Math.min(wait, delay); continue; }
        if (this.ws.readyState !== WebSocket.OPEN) return this.stop();
        pace.spend(lane, next.bytes);
        if (lane === "control") this.controlTurns = (this.controlTurns + 1) % 4;
        this.waiting[lane].delete(next);
        this.waitingBytes -= next.bytes;
        this.put(next.value, next.link);
        const link = next.link;
        if (link) {
          link.queued.shift();
          link.queuedBytes -= next.bytes;
          const following = link.queued[0];
          if (following) this.waiting[following.lane].add(following);
          else if (link.final === "ending") {
            this.forget(link);
            if (link.revocation) this.enqueue(link.revocation, undefined, true);
          }
        }
        wait = 0;
      }
      if (!wait) continue;
      if (wait !== Infinity) this.resume = setTimeout(() => this.flush(), wait);
      return;
    }
  }

  private remove(key: string, ended = false) {
    const link = this.links.get(key);
    for (const stage of ["admitted", "pairing-verified"]) {
      const pending = stage + ":" + key;
      const reply = this.replies.get(pending);
      // A command already sent can still be acknowledged after a local close.
      if (!reply || (!ended && !link?.queued.some(item => item.value === reply.command))) continue;
      this.replies.delete(pending);
      for (const item of reply.waiting) sendLocal(this.control!, { kind: "refused", id: item.id });
    }
    if (!link) return;
    this.forget(link);
    if (link.revocation) this.send(link.revocation, undefined, true);
    else this.flush();
  }

  private forget(link: Link) {
    this.links.delete(keyOf(link.info));
    clearTimeout(link.limit);
    if (link.admitted) this.pace?.setShare(RELAY_SPLIT_RATE_SHARE, --this.admitted);
    for (const item of link.queued) {
      this.waiting[item.lane].delete(item);
      this.waitingBytes -= item.bytes;
    }
    link.queued.length = link.queuedBytes = 0;
  }

  /** Ends a line in the Relay: with its pass, where the engine wants that dead, or by itself. */
  private cut(link: Link, first = false) {
    if (this.stopped || this.links.get(keyOf(link.info)) !== link) return;
    this.remove(keyOf(link.info));
    if (!link.revocation) this.send(endedNotice(link.info), undefined, first);
    link.socket.destroy();
  }

  private limit(link: Link) {
    link.limit ??= setTimeout(() => this.cut(link, true), LAST_RECORDS_MS);
  }

  private open(name: "relay.sock" | "relay-control.sock", connected: (s: Duplex) => void) {
    return this.options.link?.open(name, connected) ?? openPrivateLink(this.options.runtimeDir, name, connected);
  }

  private notice(text: string, deadline: NodeJS.Timeout) {
    const answer = text === "pong" && this.asked.shift();
    if (answer) return this.answered(answer);
    const notice = roomNotice.parse(JSON.parse(text));
    if (!this.publisher) {
      if (notice.kind !== "ready") throw unavailable();
      const { roomKey, roomId, token } = this.options;
      const ready = notice;
      this.manyPasses = ready.features?.includes("many-passes") ?? false;
      this.many = ready.features?.includes("many") ?? false;
      if (this.many && ready.rates === "split") this.pace = new RelayPace(RELAY_SPLIT_RATE_SHARE);
      this.publisher = new PassPublisher(roomKey, roomId, notice.epoch, notice.challenge);
      const control = this.open("relay-control.sock", s =>
        sendLocal(s, { kind: "connect", token, roomId, epoch: notice.epoch, ...(notice.rates ? { rates: notice.rates } : {}),
          ...(notice.slow && { slow: true, resetIn: notice.resetIn }),
          ...(notice.features ? { features: notice.features } : {}) }));
      this.control = control;
      control.once("close", this.stop);
      localFrames(control, frame => {
        const command = engineCommand.parse(frame);
        if (!this.session) {
          if (command.kind !== "connected" || this.stopped) throw unavailable();
          this.session = command.token;
          if (this.pendingPace) sendLocal(control, this.pendingPace);
          this.pendingPace = undefined;
          clearTimeout(deadline);
          this.heartbeat = setInterval(() => {
            if (this.missed >= 2) return this.stop();
            this.missed++;
            if (this.ws.readyState !== WebSocket.OPEN) return this.stop();
            this.ask();
          }, 30_000);
          this.ready.resolve();
          return;
        }
        if (command.kind === "connected" || this.stopped) throw unavailable();
        const { id, ...body } = command;
        if (body.kind === "issue") {
          const now = Date.now();
          if (body.until !== undefined && body.until <= now) return sendLocal(control, { kind: "refused", id });
          const publication = this.publisher!.issue(body.scope, now, body.until);
          const { pass } = publication;
          this.request("published:" + pass.passId, { id, pass }, publication);
        } else if (body.kind === "keep") {
          const { session, reentry } = body.pair, now = Date.now();
          if (!this.manyPasses || session.exp <= now || reentry.exp <= now ||
              ![...this.links.values()].some(({ info }) => info.scope === "session" && info.passId === session.passId))
            return sendLocal(control, { kind: "refused", id });
          sendLocal(control, { kind: "ack", id, pair: {
            session: this.publisher!.keep("session", session, now), reentry: this.publisher!.keep("reentry", reentry, now),
          } });
        } else if (body.kind === "revoke") {
          // The Relay cuts this pass's line at once. The engine ends it too, over another
          // channel, so its last records may still be on their way here or wait their turn.
          const line = this.pace && [...this.links.values()].find(({ info, final }) => info.passId === body.passId && (final || info.scope === "session"));
          this.request("revoked:" + body.passId, { id }, body, line);
        } else if (body.kind === "restore") {
          // Only into a room that keeps recovery passes; another room would close this socket.
          if (!ready.features?.includes("recovery") || body.epoch === ready.epoch || body.exp <= Date.now())
            return sendLocal(control, { kind: "refused", id });
          const pass = this.publisher!.resign(body);
          this.request("restored:" + pass.passId, { id }, { kind: "restore", pass });
        } else if (body.kind === "certificate") {
          this.request("stored:" + body.certificate.generation, { id }, body);
        } else if (this.links.has(keyOf(body))) {
          this.request(body.kind + ":" + keyOf(body), { id }, body, this.links.get(keyOf(body)));
        } else {
          sendLocal(control, { kind: "refused", id });
        }
      });
      return;
    }
    if (notice.kind === "ready") throw unavailable();
    if (notice.kind === "pace") {
      if (this.session) sendLocal(this.control!, notice);
      else this.pendingPace = notice;
      return;
    }
    if (notice.kind === "stream") {
      const { kind: _kind, ...info } = notice;
      if (!this.session) {
        // The room may already have live passes when a connector restarts.
        this.send(endedNotice(info));
        return;
      }
      this.attach(info, this.session);
      return;
    }
    if (notice.kind === "ended") {
      const key = keyOf(notice);
      const link = this.links.get(key);
      this.remove(key, true);
      link?.socket.destroy();
      return;
    }
    if (notice.kind === "restore-refused" || notice.kind === "publish-refused") {
      if (notice.kind === "publish-refused" && !this.manyPasses) throw unavailable();
      const key = (notice.kind === "restore-refused" ? "restored:" : "published:") + notice.passId;
      const reply = this.replies.get(key);
      if (!reply) throw unavailable();
      this.replies.delete(key);
      for (const item of reply.waiting) sendLocal(this.control!, notice.kind === "publish-refused"
        ? { kind: "pass-limit", id: item.id } : { kind: "refused", id: item.id, reason: notice.reason });
      return;
    }
    if (this.pace && notice.kind === "admitted") {
      const link = this.links.get(keyOf(notice));
      if (link && !link.admitted) {
        link.admitted = true;
        this.pace.setShare(RELAY_SPLIT_RATE_SHARE, ++this.admitted);
      }
    }
    const suffix = "passId" in notice ? notice.passId : notice.kind === "stored" ? notice.generation : keyOf(notice);
    const key = notice.kind + ":" + suffix;
    const reply = this.replies.get(key);
    if (!reply) throw unavailable();
    this.replies.delete(key);
    const livePasses = this.manyPasses && notice.kind === "pairing-verified" ? notice.livePasses : undefined;
    for (const item of reply.waiting) sendLocal(this.control!, { kind: "ack", ...item, livePasses });
  }

  private request(key: string, reply: Reply, command: object, link?: Link) {
    const wire = JSON.stringify(command);
    const prior = this.replies.get(key);
    if (prior) {
      // Reply keys can coincide even for conflicting certificates. Only
      // identical commands can share a room acknowledgement.
      if (prior.command === wire && prior.waiting.length < 32) prior.waiting.push(reply);
      else sendLocal(this.control!, { kind: "refused", id: reply.id });
      return;
    }
    const limit = relayRequestLimit(this.manyPasses, key.startsWith("revoked:"));
    if (this.replies.size >= limit) return sendLocal(this.control!, { kind: "refused", id: reply.id });
    this.replies.set(key, { command: wire, waiting: [reply] });
    if (link && key.startsWith("revoked:")) {
      link.revocation = wire;
      return this.limit(link);
    }
    this.send(wire, link);
  }

  private attach(info: StreamInfo, token: string) {
    const key = keyOf(info);
    if (this.links.has(key)) throw unavailable();
    if (this.links.size >= relayStreams(this.many)) {
      this.send(endedNotice(info));
      return;
    }
    const socket = this.open("relay.sock", s => {
      if (this.stopped || !s.writable) return s.destroy();
      sendLocal(s, { kind: "attach", token, ...info });
      link.attached = true;
      if (link.first) sendPacket(s, info, link.first);
      link.first = undefined;
    });
    const link: Link = { info, socket, attached: false, queued: [], queuedBytes: 0 };
    this.links.set(key, link);
    socket.on("data", records(socket, packet => {
      if (keyOf(packetRoute(packet)) !== key) throw unavailable();
      // The windows of one stream let less than this be on its way.
      if (link.queuedBytes + packet.length > MAX_QUEUED) throw unavailable();
      // RelayStream.finish emits kind 3. A socket closing by itself is not proof
      // the engine finished, and Bun can omit the socket's end event.
      if (packet[1] === 3) {
        if (packet.length !== 296 || packet[2] !== 1 || packet[3] || packet.readBigUInt64BE(16)) throw unavailable();
        link.final = "close";
      }
      this.send(packet, link);
    }, () => !!link.final));
    socket.once("close", (failed?: boolean) => {
      if (this.links.get(key) !== link) return;
      if (failed || socket.errored || link.final !== "close" || !link.queued.length) return this.cut(link);
      // Keep the slot and its bytes until the pacer sent the last word, the close and
      // ended in order. The device leaving still cancels all three immediately.
      link.final = "ending";
      this.limit(link);
      this.send(endedNotice(info), link);
    });
  }
}
