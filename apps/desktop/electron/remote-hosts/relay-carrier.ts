// Dev fixture only. The operator selects the endpoint. Neither an invitation
// nor a room notice can choose the network destination or grant access.
import { relayEndpoint, relayHeaders, type TestRelayTarget } from "./relay-target";
import { logHungUp } from "./connection-log";
import { WebSocket } from "ws";
import { z } from "zod";
import type { RemotePinnedHost } from "@zeros/protocol/remote-pairing";
import { encoded, relayContext, verifyCertificate, type RelayCertificate } from "@zeros/protocol/relay/credentials";
import { beginRelay, type RelaySession } from "@zeros/protocol/relay/noise";
import { passSchema, type Pass } from "@zeros/protocol/relay/passes";
import { handshakeRecord, readHandshake, type Lane, type StreamId } from "@zeros/protocol/relay/records";
import { initialPace, MAX_PACKET, paceNotice, RELAY_FEATURES, route } from "../../src/engine/transport/relay-link";
import { decodeRelayFrame, RELAY_SPLIT_RATE_SHARE, RelayPump, RelayWire, requestLane } from "../../src/engine/transport/relay-wire";
import { encodeRemoteFrame } from "../../src/engine/transport/remote-frames";

const stream = route.extend({ kind: z.literal("stream"), ...initialPace, rates: z.literal("split").optional() });
const notice = z.strictObject({
  kind: z.literal("relay-notice"),
  /** `quota-daily`: the room's daily allowance is used until 00:00 UTC. Sent only to a peer that names `split-rates`. */
  code: z.enum(["quota", "quota-daily", "full", "pass-expired", "pass-revoked", "paused", "replaced", "host-offline", "host-stale", "ended"]),
  /** With `quota-daily`: milliseconds until 00:00 UTC by the room's clock, which a controller's clock may not match. */
  resetIn: z.number().optional(),
});
export type RelayEvidence =
  | z.infer<typeof notice>
  /** Relay no longer knows the room (`410 room-unknown`), as after a long host absence. Never sent in the stream. */
  | { kind: "relay-notice"; code: "room-expired" }
  | { kind: "relay-disconnected" | "relay-unavailable" | "relay-protocol-error" };

/** Room notices describe connectivity only. They never change grants. */
export class RelayOpenError extends Error {
  constructor(readonly evidence: RelayEvidence) { super("relay-unavailable"); }
}

export interface DevRelayOptions extends TestRelayTarget {
  enabled: boolean;
  signal: AbortSignal;
  roomId: string;
  pin: RemotePinnedHost;
  pass: Pass;
  certificate: RelayCertificate;
  mayAct(): boolean;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("relay-unavailable");
}

const roomGone = (status: number | undefined, code: unknown) => status === 410 && code === "room-unknown";

function target(opts: DevRelayOptions) {
  check(opts.enabled === true);
  check(!opts.signal.aborted && opts.mayAct());
  const { environment, origin } = relayEndpoint(opts);
  const room = { roomId: encoded(16).parse(opts.roomId), environment };
  const pass = passSchema.parse(opts.pass);
  check(pass.roomId === room.roomId && Date.now() < pass.exp && opts.certificate.environment === environment);
  const authorization = "Bearer " + Buffer.from(JSON.stringify(pass)).toString("base64url");
  return { address: origin, room, headers: { Authorization: authorization } };
}

/** Only an already pinned host can advance the stored key generation. The
 * previous certificate may have expired while the controller was offline. */
export async function latestRelayCertificate(options: DevRelayOptions) {
  const opts = { ...options, certificate: { ...options.certificate }, pin: { ...options.pin } };
  const { address, room, headers } = target(opts);
  const response = await fetch(address + "/certificate", {
    headers: relayHeaders(opts, "/certificate", headers), signal: AbortSignal.any([opts.signal, AbortSignal.timeout(5000)]), redirect: "error",
  }).catch(error => {
    if (opts.signal.aborted) throw error;
    throw new RelayOpenError({ kind: "relay-unavailable" });
  });
  if (roomGone(response.status, response.headers.get("x-relay-notice"))) {
    await response.body?.cancel().catch(() => undefined);
    throw new RelayOpenError({ kind: "relay-notice", code: "room-expired" });
  }
  const reader = response.body?.getReader();
  check(reader);
  try {
    if (response.status === 403) throw new RelayOpenError({ kind: "relay-notice", code: "pass-revoked" });
    check(response.status === 200);
    const bytes = Buffer.alloc(2048);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value.length <= bytes.length - n);
      bytes.set(value, n);
      n += value.length;
    }
    check(!opts.signal.aborted && opts.mayAct());
    return verifyCertificate(opts.pin, room, JSON.parse(bytes.toString("utf8", 0, n)), Date.now(), opts.certificate);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export interface RelayConnection {
  readonly channel: RelaySession;
  readonly ended: Promise<RelayEvidence>;
  readonly closed: boolean;
  readonly slow?: boolean;
  /** Bytes that were sent and may not have arrived yet. */
  readonly onTheWay?: number;
  /** After verifying a signed session welcome only. */
  admit(): void;
  send(frame: Buffer): void;
  close(): void;
}

export async function openDevRelay(
  options: DevRelayOptions,
  receive: (bytes: Uint8Array, lane: Lane) => void,
): Promise<RelayConnection> {
  const { signal, mayAct } = options;
  const { address, room, headers } = target(options);
  const cert = verifyCertificate(options.pin, room, options.certificate, Date.now());
  const start = beginRelay(relayContext(cert), Buffer.from(cert.relayKey, "base64url"));
  const sessionPass = options.pass.scope === "session";
  check(!signal.aborted && mayAct());
  return new Promise<RelayConnection>((resolve, reject) => {
    const ws = new WebSocket(address.replace(/^http/, "ws") + "/stream", {
      headers: relayHeaders(options, "/stream", { ...headers, ...RELAY_FEATURES }), perMessageDeflate: false, followRedirects: false, maxPayload: MAX_PACKET, handshakeTimeout: 5_000,
    });
    let closed = false;
    let admitted = false, slow = false;
    let id: StreamId | undefined;
    let wire: RelayWire | undefined;
    const pump = new RelayPump();
    let finish!: (evidence: RelayEvidence) => void;
    const ended = new Promise<RelayEvidence>(done => { finish = done; });
    const timeout = setTimeout(() => stop({ kind: "relay-unavailable" }), 10_000);
    const close = () => stop({ kind: "relay-disconnected" });
    function stop(evidence: RelayEvidence) {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", close);
      wire?.destroy();
      ws.terminate();
      finish(evidence);
      reject(new RelayOpenError(evidence));
    }
    ws.on("error", close);
    ws.once("unexpected-response", (_request, response) => {
      const code = response.headers["x-relay-notice"];
      if (response.statusCode === 403) {
        stop({ kind: "relay-notice", code: "pass-revoked" });
      } else if (roomGone(response.statusCode, code)) {
        stop({ kind: "relay-notice", code: "room-expired" });
      } else if (response.statusCode === 503 && (code === "host-offline" || code === "host-stale")) {
        stop({ kind: "relay-notice", code });
      } else {
        stop({ kind: "relay-protocol-error" });
      }
      response.destroy();
    });
    ws.once("close", close);
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    ws.on("message", (data, binary) => {
      if (closed) return;
      try {
        check(Buffer.isBuffer(data));
        if (!binary) {
          check(data.length <= 512);
          const frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
          if (id) {
            if (frame?.kind !== "pace") return stop(notice.parse(frame));
            slow = paceNotice.parse(frame).slow;
            return;
          }
          const route = stream.parse(frame);
          slow = route.slow === true;
          id = { streamId: Buffer.from(route.stream, "base64url").readBigUInt64BE(), generation: route.generation };
          if (route.rates === "split") pump.setShare(RELAY_SPLIT_RATE_SHARE);
          check(!signal.aborted && mayAct());
          ws.send(handshakeRecord(id, start.message));
          return;
        }
        check(id);
        if (wire) return wire.packet(data);
        const channel = start.finish(readHandshake(id, data));
        clearTimeout(timeout);
        wire = new RelayWire(pump, id, channel, {
          get bufferedAmount() { return ws.bufferedAmount; },
          send(packet) {
            check(ws.readyState === WebSocket.OPEN && !signal.aborted && mayAct());
            ws.send(packet, error => error ? close() : pump.wake());
          },
          close(why) {
            if (why) logHungUp(options.pin.hostId, "relay-carrier", why);
            close();
          },
        }, "controller", receive);
        resolve({
          channel, ended, close,
          get closed() { return closed; },
          get slow() { return slow; },
          get onTheWay() { return wire!.onTheWay; },
          admit() {
            check(sessionPass && !closed && mayAct());
            wire!.stream.admit();
            admitted = true;
          },
          send(frame) {
            check(!closed && !signal.aborted && mayAct());
            if (!admitted || requestLane(decodeRelayFrame(frame)) === "control") wire!.writeControl(frame);
            else wire!.write(frame);
          },
        });
      } catch {
        stop({ kind: "relay-protocol-error" });
      }
    });
  });
}

export const relaySend = (connection: RelayConnection, frame: unknown) => connection.send(encodeRemoteFrame(frame));
