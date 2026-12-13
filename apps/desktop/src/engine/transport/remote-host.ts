// ──────────────────────────────────────────────────────────
// Remote host controller transport: a private Unix socket
// ──────────────────────────────────────────────────────────
//
// The only way a controller reaches a host profile. It listens on a Unix
// socket in an owner-only directory inside the profile's runtime directory;
// it never opens a TCP port. A connection's first frame must be an
// authenticated hello. Anything else, or a credential the host did not issue,
// closes the connection before it is registered, before any event, and before
// any byte is written back.
//
// Every later frame is validated, then handed to the HostAdapter. Nothing
// here reaches ZerosEngine.handleMessage: this transport does not feed the
// engine's Transport/router path, and the engine's local multiplayer routing
// (routeToSession, relay classification, disconnect cancellation) never sees
// a controller. Administration (grants, credentials, repository approval) has
// no frame here at all; it is an in-process API of the host.
// ──────────────────────────────────────────────────────────

import { lstatSync, mkdirSync, chmodSync, unlinkSync, type Stats } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import {
  REMOTE_PROTOCOL,
  RemoteHelloSchema,
  authorizeRemoteResume,
  negotiateRemoteVersion,
  remoteEventVisible,
  remoteGrantStanding,
  type RemoteEventCursor,
  type RemoteEventScope,
  type RemotePrincipal,
  type RemoteWorkspaceBinding,
} from "@zeros/protocol/remote-host";
import type { HostAdapter, HostEventRouting, HostResult, RemoteHostEvent } from "../host/adapter";
import { principalOf, type ControllerAuthority } from "../host/controllers";

/** Remote protocol versions this host speaks. */
export const REMOTE_HOST_VERSIONS: readonly number[] = Object.freeze([1]);

/** Events kept per controller for resume. Older ones need a fresh snapshot. */
export const REMOTE_REPLAY_LIMIT = 1024;

const HEADER_BYTES = 4;
/** Linux allows 108 bytes in sun_path and macOS 104, both with a terminating NUL. */
const MAX_SOCKET_PATH_BYTES = 103;
const MAX_IN_FLIGHT = 32;
/** A controller that stops reading is dropped rather than buffered without bound. */
const MAX_QUEUED_WRITE_BYTES = 2 * MAX_BRIDGE_FRAME_BYTES;

export class RemoteHostSocketError extends Error {
  readonly code = "REMOTE_HOST_SOCKET";
}

class FrameError extends Error {}

// ── Frames ──────────────────────────────────────────────

const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");
const requestId = z.string().min(1).max(64);

const HelloFrameSchema = z.object({
  type: z.literal("hello"),
  hello: RemoteHelloSchema.extend({ hostId: uuid, profileId: uuid }),
  controllerId: uuid,
  credential: z.string().min(1).max(256),
}).strict();

/** Every frame a controller may send once admitted. There is deliberately no administration frame. */
const ControllerFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("operate"), id: requestId, request: z.unknown(), params: z.unknown().optional() }).strict(),
  /** Read-only: what the host recorded for an operation already sent. Never claims or starts it. */
  z.object({ type: z.literal("status"), id: requestId, request: z.unknown(), params: z.unknown().optional() }).strict(),
  z.object({ type: z.literal("read"), id: requestId, request: z.unknown() }).strict(),
  z.object({ type: z.literal("answer"), id: requestId, request: z.unknown() }).strict(),
  z.object({ type: z.literal("resume"), id: requestId, bootId: uuid.optional(), cursor: z.unknown().optional() }).strict(),
  /** The controller's own unanswered prompts as the host holds them now, with their original deadlines. */
  z.object({ type: z.literal("pending"), id: requestId }).strict(),
]);
type ControllerFrame = z.infer<typeof ControllerFrameSchema>;

/** Length-prefixed (4-byte big-endian) UTF-8 JSON, at most MAX_BRIDGE_FRAME_BYTES of body. */
export function encodeRemoteFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_BRIDGE_FRAME_BYTES) throw new FrameError("frame too large");
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Incremental decoder. Throws on an oversized, empty or malformed frame; the caller closes the connection. */
export class RemoteFrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    const frames: unknown[] = [];
    while (this.buffered.length >= HEADER_BYTES) {
      const length = this.buffered.readUInt32BE(0);
      if (length === 0 || length > MAX_BRIDGE_FRAME_BYTES) throw new FrameError("frame size out of bounds");
      if (this.buffered.length < HEADER_BYTES + length) break;
      const body = this.buffered.subarray(HEADER_BYTES, HEADER_BYTES + length);
      this.buffered = this.buffered.subarray(HEADER_BYTES + length);
      try {
        frames.push(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
      } catch {
        throw new FrameError("frame is not JSON");
      }
    }
    return frames;
  }
}

// ── Private socket directory ────────────────────────────

const currentUid = () => process.getuid?.();

function ownedByUs(stat: Stats): boolean {
  const uid = currentUid();
  return uid === undefined || stat.uid === uid;
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export interface ControllerSocketLocation {
  dir: string;
  socketPath: string;
  /** Identity of the directory as checked, so a swap before listen is caught. */
  dirIdentity: { dev: number; ino: number };
}

/**
 * An owner-only directory for one of the host's private sockets, inside the
 * profile's runtime directory. A directory that is a link, belongs to someone
 * else or is open to anyone else is refused, never repaired. A leftover socket
 * is removed: the profile lock already guarantees no other host serves it.
 */
export function preparePrivateSocket(runtimeDir: string, subdir: string, file: string, label: string): ControllerSocketLocation {
  const runtime = lstatOrNull(runtimeDir);
  if (!runtime || runtime.isSymbolicLink() || !runtime.isDirectory())
    throw new RemoteHostSocketError("The host profile's runtime directory is missing or is not a real directory.");
  if (!ownedByUs(runtime)) throw new RemoteHostSocketError("The host profile's runtime directory belongs to another user.");
  if ((runtime.mode & 0o022) !== 0) throw new RemoteHostSocketError("The host profile's runtime directory is writable by other users.");

  const dir = path.join(runtimeDir, subdir);
  if (!lstatOrNull(dir)) mkdirSync(dir, { mode: 0o700 });
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new RemoteHostSocketError(`The ${label} directory is a link or not a directory.`);
  if (!ownedByUs(stat)) throw new RemoteHostSocketError(`The ${label} directory belongs to another user.`);
  if ((stat.mode & 0o777) !== 0o700) throw new RemoteHostSocketError(`The ${label} directory must be private to its owner (0700).`);

  const socketPath = path.join(dir, file);
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES)
    throw new RemoteHostSocketError("The host profile's path is too long for a Unix socket; use a shorter profile directory.");
  const existing = lstatOrNull(socketPath);
  if (existing) {
    if (!existing.isSocket() || !ownedByUs(existing))
      throw new RemoteHostSocketError(`Something other than this host's socket is in the ${label} directory.`);
    unlinkSync(socketPath);
  }
  return { dir, socketPath, dirIdentity: { dev: stat.dev, ino: stat.ino } };
}

export function prepareControllerSocket(runtimeDir: string): ControllerSocketLocation {
  return preparePrivateSocket(runtimeDir, "remote", "controller.sock", "controller socket");
}

/** After listen: the directory is the one checked, and the socket is ours and owner-only. */
export function assertPrivateSocket(location: ControllerSocketLocation, label: string): void {
  chmodSync(location.socketPath, 0o600);
  const dir = lstatSync(location.dir);
  const socket = lstatSync(location.socketPath);
  if (dir.isSymbolicLink() || dir.dev !== location.dirIdentity.dev || dir.ino !== location.dirIdentity.ino ||
    !socket.isSocket() || !ownedByUs(socket) || (socket.mode & 0o777) !== 0o600)
    throw new RemoteHostSocketError(`The ${label} directory changed while the host was starting.`);
}

/** Removes a socket this process listened on, and nothing else. */
export function removePrivateSocket(socketPath: string): void {
  const left = lstatOrNull(socketPath);
  if (left?.isSocket() && ownedByUs(left)) unlinkSync(socketPath);
}

// ── Transport ───────────────────────────────────────────

export interface RemoteHostTransportDeps {
  hostId: string;
  profileId: string;
  /** This run's boot id; cursors from another run are refused. */
  bootId: string;
  /** The profile's runtime directory (the profile layout's runtimeDir). */
  runtimeDir: string;
  /** Read-only: authenticate and look up grants. The transport cannot change one. */
  authority: ControllerAuthority;
  adapter: Pick<HostAdapter, "operate" | "status" | "read" | "answer" | "pendingRequests" | "promptLive">;
  /** The host administrator's repository approval, checked again at every delivery. */
  repositoryApproved(repositoryId: string): boolean;
  /** The host's current binding for a remote workspace id. */
  binding(workspaceId: string): RemoteWorkspaceBinding | undefined;
  now?: () => number;
  replayLimit?: number;
  handshakeTimeoutMs?: number;
}

type Entry = {
  sequence: number;
  /** The recipient's grant epoch when the event was buffered for it. */
  grantEpoch: number;
  scope: RemoteEventScope;
  event: RemoteHostEvent;
  routing: HostEventRouting;
};

type Stream = { grantEpoch: number; next: number; entries: Entry[] };

type Session = {
  socket: Socket;
  principal: RemotePrincipal;
  /** Receives events only after it resumed or started fresh. */
  live: boolean;
  inFlight: number;
};

export type RemoteResumeResult =
  | { ok: true; result: { bootId: string; cursor: RemoteEventCursor; replayed: number } }
  | { ok: false; reason: string };

export class RemoteHostTransport {
  private server: Server | null = null;
  private location: ControllerSocketLocation | null = null;
  private readonly pending = new Set<Socket>();
  private readonly sessions = new Map<string, Set<Session>>();
  private readonly streams = new Map<string, Stream>();
  /** Accepted adapter work, tracked apart from the socket that asked for it: a disconnect never cancels it, and stop waits for it. */
  private readonly outstanding = new Set<Promise<void>>();
  private admitting = false;
  private unsubscribe: (() => void) | null = null;
  private readonly now: () => number;
  private readonly replayLimit: number;
  private readonly handshakeTimeoutMs: number;

  constructor(private readonly deps: RemoteHostTransportDeps) {
    this.now = deps.now ?? Date.now;
    this.replayLimit = Math.max(1, deps.replayLimit ?? REMOTE_REPLAY_LIMIT);
    this.handshakeTimeoutMs = deps.handshakeTimeoutMs ?? 5_000;
  }

  /** The socket path once started. */
  get socketPath(): string | null {
    return this.location?.socketPath ?? null;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const location = prepareControllerSocket(this.deps.runtimeDir);
    const server = createServer({ allowHalfOpen: false }, socket => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(location.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    try {
      assertPrivateSocket(location, "controller socket");
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      throw error;
    }
    this.server = server;
    this.location = location;
    this.admitting = true;
    this.unsubscribe = this.deps.authority.onChange(controllerId => this.grantChanged(controllerId));
  }

  /**
   * Stops admission first (no new connection, frame or request is accepted and
   * every connection closes), then waits until every request the host already
   * accepted has settled. Only then may the caller release the profile: a
   * create whose controller disconnected is still finished and recorded.
   */
  async stop(): Promise<void> {
    this.admitting = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const socket of this.pending) socket.destroy();
    this.pending.clear();
    for (const set of this.sessions.values()) for (const session of set) session.socket.destroy();
    this.sessions.clear();
    const server = this.server;
    const location = this.location;
    this.server = null;
    this.location = null;
    try {
      if (server) await new Promise<void>(resolve => server.close(() => resolve()));
      if (location) removePrivateSocket(location.socketPath);
    } finally {
      await this.drained();
    }
  }

  /** Requests accepted and not yet settled, whatever became of their connections. */
  get outstandingRequests(): number {
    return this.outstanding.size;
  }

  private async drained(): Promise<void> {
    while (this.outstanding.size) await Promise.allSettled([...this.outstanding]);
  }

  /** Connected, admitted sessions of one controller. */
  connected(controllerId: string): number {
    return this.sessions.get(controllerId)?.size ?? 0;
  }

  /**
   * The adapter's publish sink. Buffers the event for each controller whose
   * current grant may see it, then delivers it to that controller's live
   * sessions. Nothing is buffered for a controller that may not see it.
   */
  publish(scope: RemoteEventScope, event: RemoteHostEvent, routing: HostEventRouting): void {
    if (!this.server) return;
    const approved = this.approvalOnce();
    if (!this.stillApplies(scope, event, routing, approved)) return;
    // Read after verification, which can take seconds: the clock decides last.
    const now = this.now();
    if (!this.promptCurrent(event, now)) return;
    for (const controllerId of this.deps.authority.activeControllerIds()) {
      const grant = this.deps.authority.grant(controllerId);
      if (!grant) continue;
      const principal = principalOf(grant);
      if (!remoteEventVisible(grant, principal, scope, now).ok) continue;
      if (isPrompt(scope) && routing.turnGrantEpoch !== grant.epoch) continue;
      const stream = this.stream(controllerId, grant.epoch);
      const entry: Entry = { sequence: stream.next++, grantEpoch: grant.epoch, scope, event, routing };
      stream.entries.push(entry);
      if (stream.entries.length > this.replayLimit) stream.entries.splice(0, stream.entries.length - this.replayLimit);
      for (const session of this.sessions.get(controllerId) ?? []) if (session.live) this.deliver(session, entry, approved);
    }
  }

  // ── Connections ───────────────────────────────────────

  private accept(socket: Socket): void {
    if (!this.admitting) {
      socket.destroy();
      return;
    }
    this.pending.add(socket);
    const decoder = new RemoteFrameDecoder();
    let session: Session | null = null;
    const timer = setTimeout(() => socket.destroy(), this.handshakeTimeoutMs);
    timer.unref?.();
    const drop = () => {
      clearTimeout(timer);
      this.pending.delete(socket);
      // A disconnect only unregisters the session. Turns it started keep
      // running and its pending prompts keep their original expiry.
      if (session) this.unregister(session);
    };
    socket.on("close", drop);
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (socket.destroyed) return;
        if (!session) {
          session = this.admit(socket, frame);
          if (!session) {
            socket.destroy();
            return;
          }
          clearTimeout(timer);
          continue;
        }
        this.dispatch(session, frame);
      }
    });
  }

  /** The first frame. Returns null, having written nothing, unless the credential and hello are good. */
  private admit(socket: Socket, frame: unknown): Session | null {
    const parsed = HelloFrameSchema.safeParse(frame);
    if (!parsed.success) return null;
    const { hello, controllerId, credential } = parsed.data;
    if (hello.hostId !== this.deps.hostId || hello.profileId !== this.deps.profileId) return null;
    const grant = this.deps.authority.authenticate(controllerId, credential);
    if (!grant || grant.controllerId !== controllerId) return null;
    const principal = principalOf(grant);
    if (!remoteGrantStanding(grant, principal, this.now()).ok) return null;
    const negotiated = negotiateRemoteVersion(hello.versions, REMOTE_HOST_VERSIONS);
    if ("error" in negotiated) return null;

    const session: Session = { socket, principal, live: false, inFlight: 0 };
    this.pending.delete(socket);
    let set = this.sessions.get(controllerId);
    if (!set) this.sessions.set(controllerId, set = new Set());
    set.add(session);
    this.send(session, {
      type: "welcome",
      hello: { protocol: REMOTE_PROTOCOL, versions: [...REMOTE_HOST_VERSIONS], hostId: this.deps.hostId, profileId: this.deps.profileId },
      version: negotiated.version,
      bootId: this.deps.bootId,
      principal,
    });
    return session;
  }

  private unregister(session: Session): void {
    const set = this.sessions.get(session.principal.controllerId);
    if (!set) return;
    set.delete(session);
    if (!set.size) this.sessions.delete(session.principal.controllerId);
  }

  private standing(session: Session): boolean {
    return remoteGrantStanding(this.deps.authority.grant(session.principal.controllerId), session.principal, this.now()).ok;
  }

  private dispatch(session: Session, frame: unknown): void {
    const parsed = ControllerFrameSchema.safeParse(frame);
    // A frame outside the protocol, an administration request included, ends the connection.
    if (!this.admitting || !parsed.success || !this.standing(session) || session.inFlight >= MAX_IN_FLIGHT) {
      session.socket.destroy();
      return;
    }
    const request = parsed.data;
    if (request.type === "resume") {
      this.send(session, { type: "result", id: request.id, result: this.resume(session, request) });
      return;
    }
    session.inFlight += 1;
    const work: Promise<void> = this.route(session, request)
      .catch((): HostResult => ({ ok: false, reason: "failed" }))
      .then(result => {
        session.inFlight -= 1;
        if (!session.socket.destroyed) this.send(session, { type: "result", id: request.id, result });
      })
      .finally(() => this.outstanding.delete(work));
    this.outstanding.add(work);
  }

  /** Every request reaches the host adapter, which authorizes it again; the session's principal is the authenticated one. */
  private route(session: Session, request: Exclude<ControllerFrame, { type: "resume" }>): Promise<HostResult> {
    switch (request.type) {
      case "pending":
        return this.deps.adapter.pendingRequests(session.principal);
      case "operate":
        return this.deps.adapter.operate(session.principal, request.request, request.params);
      case "status":
        return this.deps.adapter.status(session.principal, request.request, request.params);
      case "read":
        return this.deps.adapter.read(session.principal, request.request);
      case "answer":
        return this.deps.adapter.answer(session.principal, request.request);
    }
  }

  // ── Events ────────────────────────────────────────────

  private stream(controllerId: string, grantEpoch: number): Stream {
    const existing = this.streams.get(controllerId);
    if (existing && existing.grantEpoch === grantEpoch) return existing;
    // A new epoch starts a new stream: nothing buffered under the old grant is ever replayed.
    const stream: Stream = { grantEpoch, next: (existing?.next ?? 1), entries: [] };
    this.streams.set(controllerId, stream);
    return stream;
  }

  private cursor(principal: RemotePrincipal, sequence: number): RemoteEventCursor {
    return { ...principal, bootId: this.deps.bootId, sequence };
  }

  private resume(session: Session, request: Extract<ControllerFrame, { type: "resume" }>): RemoteResumeResult {
    if (session.live) return { ok: false, reason: "invalid-request" };
    const { principal } = session;
    const stream = this.stream(principal.controllerId, principal.grantEpoch);
    const last = stream.next - 1;
    const start = (replayed: number): RemoteResumeResult => {
      session.live = true;
      return { ok: true, result: { bootId: this.deps.bootId, cursor: this.cursor(principal, last), replayed } };
    };
    if (request.cursor === undefined && request.bootId === undefined) return start(0);
    if (request.bootId !== this.deps.bootId) return { ok: false, reason: "snapshot-required" };
    const decision = authorizeRemoteResume(
      this.deps.authority.grant(principal.controllerId), principal, request.cursor as RemoteEventCursor, this.now(),
    );
    if (!decision.ok) return { ok: false, reason: decision.reason === "stale-grant" ? "snapshot-required" : decision.reason };
    const cursor = request.cursor as RemoteEventCursor;
    // Sequences restart with every run, so a cursor another run issued names
    // different events even when its number is in range here.
    if (cursor.bootId !== this.deps.bootId) return { ok: false, reason: "snapshot-required" };
    const from = cursor.sequence;
    const oldest = stream.entries[0]?.sequence ?? stream.next;
    if (from > last || from + 1 < oldest) return { ok: false, reason: "snapshot-required" };
    // One replay pass verifies each repository once; grants, bindings, prompt
    // liveness and the clock are still read afresh for every entry.
    const approved = this.approvalOnce();
    let replayed = 0;
    for (const entry of stream.entries) if (entry.sequence > from && this.deliver(session, entry, approved)) replayed += 1;
    return start(replayed);
  }

  /**
   * Whether an event still applies at all: its repository approved and its
   * turn's binding current. The clock is not read here: callers check grant
   * and prompt expiry after this returns, because verification can take seconds.
   */
  private stillApplies(
    scope: RemoteEventScope, event: RemoteHostEvent, routing: HostEventRouting,
    approved: (repositoryId: string) => boolean = id => this.deps.repositoryApproved(id),
  ): boolean {
    if (scope.hostId !== this.deps.hostId || scope.profileId !== this.deps.profileId) return false;
    if (!approved(scope.repositoryId)) return false;
    const binding = this.deps.binding(routing.workspaceId);
    if (!binding || binding.workspaceId !== event.workspaceId || binding.repositoryId !== scope.repositoryId ||
      binding.generation !== routing.bindingGeneration)
      return false;
    return true;
  }

  /** A prompt is offered only before its deadline and while the host still holds it; other events always pass. */
  private promptCurrent(event: RemoteHostEvent, now: number): boolean {
    if (event.kind !== "permission" && event.kind !== "question") return true;
    if (event.expiresAt <= now) return false;
    // Answered, cancelled, expired or ended: a prompt the host no longer holds is never offered again.
    return this.deps.adapter.promptLive(event.requestId, event.resolverEpoch);
  }

  /** Repository approval remembered for one synchronous pass: verification runs Git probes. */
  private approvalOnce(): (repositoryId: string) => boolean {
    const seen = new Map<string, boolean>();
    return repositoryId => {
      let approved = seen.get(repositoryId);
      if (approved === undefined) seen.set(repositoryId, approved = this.deps.repositoryApproved(repositoryId));
      return approved;
    };
  }

  /** Re-checked at every delivery, live or replayed, against the grant, approval and binding as they stand now. */
  private deliver(session: Session, entry: Entry, approved: (repositoryId: string) => boolean): boolean {
    const { principal } = session;
    if (entry.grantEpoch !== principal.grantEpoch) return false;
    if (isPrompt(entry.scope) && entry.routing.turnGrantEpoch !== principal.grantEpoch) return false;
    // Checked before verification too, so an event this controller can't see never costs a Git probe.
    if (!remoteEventVisible(this.deps.authority.grant(principal.controllerId), principal, entry.scope, this.now()).ok) return false;
    if (!this.stillApplies(entry.scope, entry.event, entry.routing, approved)) return false;
    // Grant and prompt expiry are read after verification, immediately before the send, never once per pass.
    const now = this.now();
    if (!remoteEventVisible(this.deps.authority.grant(principal.controllerId), principal, entry.scope, now).ok) return false;
    if (!this.promptCurrent(entry.event, now)) return false;
    return this.send(session, { type: "event", cursor: this.cursor(principal, entry.sequence), event: entry.event });
  }

  /** A grant changed: sessions admitted under the old one close at once, and its buffered events go. */
  private grantChanged(controllerId: string): void {
    const grant = this.deps.authority.grant(controllerId);
    const now = this.now();
    for (const session of [...(this.sessions.get(controllerId) ?? [])]) {
      if (!remoteGrantStanding(grant, session.principal, now).ok) {
        this.unregister(session);
        session.socket.destroy();
      }
    }
    const stream = this.streams.get(controllerId);
    if (stream && (!grant || grant.epoch !== stream.grantEpoch || !remoteGrantStanding(grant, principalOf(grant), now).ok))
      stream.entries = [];
  }

  private send(session: Session, value: unknown): boolean {
    const { socket } = session;
    if (socket.destroyed) return false;
    let frame: Buffer;
    try {
      frame = encodeRemoteFrame(value);
    } catch {
      const id = (value as { id?: unknown }).id;
      if ((value as { type?: unknown }).type !== "result" || typeof id !== "string") return false;
      frame = encodeRemoteFrame({ type: "result", id, result: { ok: false, reason: "failed" } });
    }
    if (socket.writableLength + frame.length > MAX_QUEUED_WRITE_BYTES) {
      socket.destroy();
      return false;
    }
    socket.write(frame);
    return true;
  }
}

const isPrompt = (scope: RemoteEventScope) => scope.kind === "permission" || scope.kind === "question";
