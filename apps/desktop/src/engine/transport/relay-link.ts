// Local-only connector protocol. The data socket never interprets application
// frames, and the control socket has no command that can call the adapter.
import { lstatSync } from "node:fs";
import type { Duplex } from "node:stream";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { certificate, encoded, uuid } from "@zeros/protocol/relay/credentials";
import { passSchema } from "@zeros/protocol/relay/passes";
import { encodeRemoteFrame, RemoteFrameDecoder } from "./remote-frames";

export const route = z.strictObject({ stream: encoded(8), generation: z.uint32().positive() });
export const streamInfo = route.extend({ passId: encoded(16), scope: passSchema.shape.scope });
export type Route = z.infer<typeof route>;
export type StreamInfo = z.infer<typeof streamInfo>;
export const keyOf = (p: Route) => p.stream + ":" + p.generation;

/** A request header naming what this peer can read; the room then says what it does. */
export const RELAY_FEATURES = { "x-relay-features": "split-rates, slow, many" } as const;
/** What a host asks for on `/host`: also recovery passes, which only a host restores. */
export const HOST_RELAY_FEATURES = { "x-relay-features": "split-rates, recovery, slow, many, many-passes" } as const;
export const initialPace = { slow: z.literal(true).optional(), resetIn: z.int().positive().max(86_400_000).optional() };
export const paceNotice = z.strictObject({ kind: z.literal("pace"), slow: z.boolean(), resetIn: initialPace.resetIn });
/** The room charges each socket only for its own records. */
const rates = z.literal("split").optional();
/** The room keeps recovery passes and takes restores from this host socket. */
const features = z.array(z.enum(["recovery", "many", "many-passes"])).min(1).max(3).refine(items => new Set(items).size === items.length).optional();
/** Sessions, concurrent handshakes and one pairing. Keep spare channels for control and closing links. */
export const relayStreams = (many: boolean) => many ? 32 + 16 + 1 : 4 + 4 + 1;
export const relayChannels = (many: boolean) => relayStreams(many) + 7;
/** Sixteen concurrent renewals each issue a session and a re-entry pass.
 * With many-passes, reserve one additional request for the serial revocation drain. */
export const relayRequestLimit = (manyPasses: boolean, revoking: boolean) => 32 + (manyPasses && revoking ? 1 : 0);
/** Why a room did not take a restored pass; the host keeps no pass it refused. */
export const restoreRefusal = z.enum(["expired", "invalid", "conflict", "revoked", "limit"]);
export type RestoreRefusal = z.infer<typeof restoreRefusal>;
/** The room refused only the new publication. Pending revocations can still go through. */
export class RelayPassLimit extends Error {
  constructor() { super("relay-pass-limit"); }
}

export class RelayRestoreRefused extends Error {
  constructor(readonly reason: RestoreRefusal) { super("relay-restore-refused"); }
}

export const controlHello = z.strictObject({
  kind: z.literal("connect"), token: encoded(32), roomId: encoded(16), epoch: z.int().positive(), rates, features, ...initialPace,
});
export const dataHello = streamInfo.extend({ kind: z.literal("attach"), token: encoded(32) });
const stage = route.extend({ kind: z.enum(["pairing-verified", "admitted"]) });
const held = z.strictObject({ passId: encoded(16), exp: z.int().positive() });
const heldPair = z.strictObject({ session: held, reentry: held });
export type HeldPair = z.infer<typeof heldPair>;
export const engineCommand = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("connected"), token: encoded(32) }),
  z.strictObject({ kind: z.literal("keep"), id: uuid, pair: heldPair }),
  z.strictObject({ kind: z.literal("issue"), id: uuid, scope: passSchema.shape.scope, until: z.int().positive().optional() }),
  z.strictObject({ kind: z.literal("revoke"), id: uuid, passId: encoded(16) }),
  // A recovery pass of an earlier registration: the connector signs it again with the room key.
  z.strictObject({ kind: z.literal("restore"), id: uuid, passId: encoded(16), epoch: z.int().positive(), exp: z.int().positive() }),
  z.strictObject({ kind: z.literal("certificate"), id: uuid, certificate }),
  stage.extend({ id: uuid }),
]);
const livePasses = z.uint32().optional();
export const connectorReply = z.discriminatedUnion("kind", [
  paceNotice,
  z.strictObject({ kind: z.literal("ack"), id: uuid, pass: passSchema.optional(), pair: z.strictObject({ session: passSchema, reentry: passSchema }).optional(), livePasses }),
  z.strictObject({ kind: z.literal("pass-limit"), id: uuid }),
  // So many more records of this stream have left this computer.
  route.extend({ kind: z.literal("arrived"), records: z.int().positive() }),
  z.strictObject({ kind: z.literal("refused"), id: uuid, reason: restoreRefusal.optional() }),
]);
export const roomNotice = z.discriminatedUnion("kind", [
  paceNotice,
  z.strictObject({ kind: z.literal("ready"), epoch: z.int().positive(), challenge: uuid, rates, features, ...initialPace }),
  z.strictObject({ kind: z.literal("publish-refused"), passId: encoded(16) }),
  z.strictObject({ kind: z.literal("published"), passId: encoded(16) }),
  z.strictObject({ kind: z.literal("restored"), passId: encoded(16) }),
  z.strictObject({ kind: z.literal("restore-refused"), passId: encoded(16), reason: restoreRefusal }),
  z.strictObject({ kind: z.literal("revoked"), passId: encoded(16) }),
  z.strictObject({ kind: z.literal("stored"), generation: z.uint32() }),
  streamInfo.extend({ kind: z.literal("stream") }),
  route.extend({ kind: z.literal("ended"), code: z.string().max(64).optional() }),
  stage.extend({ livePasses }),
]);
export const MAX_PACKET = 65_559;
export const MAX_QUEUED = 512 * 1024;
export function packetRoute(bytes: Buffer): Route {
  if (bytes.length < 24 || bytes.length > MAX_PACKET || bytes[0] !== 4) throw new Error("Invalid relay record");
  return { stream: bytes.toString("base64url", 4, 12), generation: bytes.readUInt32BE(12) };
}

export function sendLocal(socket: Duplex, frame: unknown) {
  if (socket.destroyed || !socket.writable || socket.writableLength > MAX_QUEUED)
    throw new Error("Relay link unavailable");
  socket.write(encodeRemoteFrame(frame));
}

export function localFrames(socket: Duplex, receive: (value: unknown) => void) {
  const decoder = new RemoteFrameDecoder(2048);
  socket.on("error", () => socket.destroy());
  socket.on("data", (chunk: Buffer) => {
    try {
      decoder.append(chunk);
      while (!socket.destroyed) {
        const next = decoder.next();
        if (!next) return;
        receive(next.frame);
      }
    } catch {
      socket.destroy();
    }
  });
}

/** Length-delimited binary records. Bound before allocation even for a one-byte trickle. */
export function records(socket: Duplex, receive: (bytes: Buffer) => void, finished?: () => boolean) {
  let frame: Buffer | undefined;
  const header = Buffer.alloc(4);
  let offset = 0;
  return (chunk: Buffer) => {
    try {
      while (chunk.length && !socket.destroyed) {
        // Even part of another length prefix after a final record is invalid.
        if (finished?.()) {
          socket.destroy(new Error("Data after relay close"));
          return;
        }
        const target = frame ?? header;
        const n = chunk.copy(target, offset);
        chunk = chunk.subarray(n);
        offset += n;
        if (offset !== target.length) return;
        offset = 0;
        if (frame) {
          frame = undefined;
          receive(target);
        } else {
          const size = header.readUInt32BE();
          if (size < 24 || size > MAX_PACKET) throw new Error("Invalid relay size");
          frame = Buffer.alloc(size);
        }
      }
    } catch {
      socket.destroy();
    }
  };
}

export function sendPacket(socket: Duplex, info: Route, packet: Uint8Array, flushed?: () => void) {
  const bytes = Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength);
  if (keyOf(packetRoute(bytes)) !== keyOf(info) || !socket.writable || socket.writableLength > MAX_QUEUED)
    throw new Error("Relay stream unavailable");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  socket.write(Buffer.concat([header, bytes]), flushed);
}

// A local connector sends the launch token only to its checked host socket.
// Repeat the check before writing to guard against a replacement during connect.
export function openPrivateLink(runtimeDir: string, name: "relay.sock" | "relay-control.sock", connected: (s: Socket) => void) {
  const dir = path.join(runtimeDir, "remote");
  const file = path.join(dir, name);
  function identity() {
    if (!path.isAbsolute(runtimeDir) || Buffer.byteLength(file) > 103) throw new Error("Invalid relay path");
    const root = lstatSync(runtimeDir);
    const folder = lstatSync(dir);
    const socket = lstatSync(file);
    const uid = process.getuid?.();
    if (!root.isDirectory() || (root.mode & 0o022) || !folder.isDirectory() || (folder.mode & 0o777) !== 0o700 ||
      !socket.isSocket() || socket.nlink !== 1 || (socket.mode & 0o777) !== 0o600 ||
      uid === undefined || [root, folder, socket].some(s => s.uid !== uid))
      throw new Error("Untrusted relay socket");
    return [root, folder, socket].map(s => s.dev + ":" + s.ino).join("/");
  }
  const original = identity();
  const socket = createConnection(file);
  socket.on("error", () => socket.destroy());
  socket.once("connect", () => {
    try {
      if (original !== identity()) throw new Error("Relay socket changed");
      connected(socket);
    } catch {
      socket.destroy();
    }
  });
  return socket;
}
