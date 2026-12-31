import { ChatSlots, type ChatShare } from "../host/chat-slots";
import { DEFAULT_BINARY_READ_BYTES } from "../../../shared/remote-checkout-contract";
import { TransferPacer, RELAY_TRANSFER_PACE, wireBytes, fullTerminalBytes } from "./transfer-pace";
import type { StoredChatHistory } from "../host/stored-history";
// ──────────────────────────────────────────────────────────
// Remote host controller transport: a private Unix socket
// ──────────────────────────────────────────────────────────
//
// The direct controller connection to a host profile listens on a Unix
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

import type { RemoteAccessFrame } from "@zeros/protocol/remote-authority";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, chmodSync, unlinkSync, type Stats } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { z } from "zod";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import {
  REMOTE_PROTOCOL,
  RemoteHelloSchema,
  RemotePrincipalSchema,
  authorizeRemoteResume,
  negotiateRemoteVersion,
  remoteEventVisible,
  remoteGrantStanding,
  type RemoteEventCursor,
  type RemoteEventScope,
  type RemotePrincipal,
  type RemoteWorkspaceBinding,
} from "@zeros/protocol/remote-host";
import {
  MAX_REMOTE_INTRODUCTION_BYTES,
  REMOTE_DEVICE_KEY_VERSIONS,
  REMOTE_EMPTY_GRANT_VERSION,
  REMOTE_INTRODUCTION_TIMEOUT_MS,
  REMOTE_PAIRING_TTL_MS,
  type RemoteAccessEnded,
  type RemoteAccessEndedReason,
  type RemoteCryptoSuite,
  type RemoteDeviceSigner,
  type RemoteGrantSummary,
  type RemoteGrantUpdate,
} from "@zeros/protocol/remote-pairing";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import {
  acceptedSessionCapabilities,
  REMOTE_RELAY_RECOVERY_PASS_READ,
  REMOTE_SESSION_CAPABILITIES_READ,
  RemoteRelayRecoveryPassParamsSchema,
  RemoteChatFocusSchema, RemoteSessionCapabilitiesParamsSchema,
  REMOTE_SESSION_CAPABILITY_ROUNDS,
  type RemoteSessionCapability,
} from "@zeros/protocol/remote-agents";
import { REMOTE_OPERATION_CATALOG_READ } from "@zeros/protocol/remote-operation-catalog";
import { PreviewAppFrameSchema, type PreviewHostFrame } from "@zeros/protocol/remote-previews";
import type { HostAdapter, HostEventRouting, HostResult, RemoteHostEvent } from "../host/adapter";
import { groupWriteIsPrivate } from "../host/private-group";
import { principalOf, type ControllerAuthority } from "../host/controllers";
import { HostHandshake, type HostPairing } from "../host/device-keys";
import type { HostPairings, PairingFinal } from "../host/pairing";
import { encodeRemoteFrame, RemoteFrameDecoder } from "./remote-frames";
import { requestsForSession, resultForSession, eventForSession, operationForSession, readForSession, snapshotForSession, speaksStructuredRefusals, type RequestForms } from "./remote-refusals";

export { encodeRemoteFrame, RemoteFrameDecoder } from "./remote-frames";

/** Remote protocol versions this host speaks. */
export const REMOTE_HOST_VERSIONS: readonly number[] = Object.freeze([1]);

/**
 * What a session may negotiate with `session.capabilities` on this host: `relay-recovery` only with a Relay that issues
 * recovery passes, `repository-preparation` only for a controller that may bring repositories to it.
 */
export const HOST_SESSION_CAPABILITIES: readonly RemoteSessionCapability[] = Object.freeze(["agent-sessions", "relay-recovery", "transcript-binding", "repository-preparation", "grant-updates", "operation-catalog", "publish-requests", "questions", "agent-modes", "permission-options", "chat-rewinds", "chat-focus", "question-notes", "interruptions"]);

/** Events kept per controller for resume. Older ones need a fresh snapshot. */
export const REMOTE_REPLAY_LIMIT = 1024;
const MAX_REPLAY_UPDATES = 256;

/** Linux allows 108 bytes in sun_path and macOS 104, both with a terminating NUL. */
const MAX_SOCKET_PATH_BYTES = 103;
const MAX_IN_FLIGHT = 32;
// Permission answers and Stop must still get through when queued turns
// occupy every ordinary slot. Control traffic is bounded too.
const CONTROL_RESERVE = 2;
/** A controller that stops reading is dropped rather than buffered without bound. */
const MAX_QUEUED_WRITE_BYTES = 2 * MAX_BRIDGE_FRAME_BYTES;
/** With this much on its way to one app, its pages wait: what a chat says there stands behind no more of them. Half of what the Relay carries unconfirmed. */
const PREVIEW_QUEUED_BYTES = 128 * 1024;
/** With this much on its way out of this computer to everybody together, all pages wait: a chat of whoever loads nothing goes
 * the same way. More than one full record, so that the line stays in use while the Relay's answer to the last one is on its way. */
const PREVIEW_SHARED_BYTES = 96 * 1024;
/** Whether pages may send more on this line now. */
export const previewRoom = ({ onTheWay, shared = 0, writableLength }: Pick<ControlEndpoint, "onTheWay" | "shared" | "writableLength">) =>
  (onTheWay ?? writableLength) < PREVIEW_QUEUED_BYTES && shared < PREVIEW_SHARED_BYTES;
/** How many times a snapshot is prepared again when membership moved before its capture. */
const SNAPSHOT_ATTEMPTS = 4;
/** How long an ended session's last frame may take to flush before its socket is destroyed. */
const CLOSE_FLUSH_MS = 2_000;
/** setTimeout's longest delay; a later grant expiry re-arms in steps. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export class RemoteHostSocketError extends Error {
  readonly code = "REMOTE_HOST_SOCKET";
}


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
  z.strictObject({
    type: z.literal("relay-pass"), id: requestId,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  }),
  z.strictObject({
    type: z.literal("operate"), id: requestId, request: z.unknown(), params: z.unknown().optional(),
    expectedBindingGeneration: z.int().positive().optional(),
  }),
  /** Read-only: what the host recorded for an operation already sent. Never claims or starts it. */
  z.object({ type: z.literal("status"), id: requestId, request: z.unknown(), params: z.unknown().optional() }).strict(),
  z.object({ type: z.literal("read"), id: requestId, request: z.unknown(), includeTranscriptBinding: z.literal(true).optional() }).strict(),
  z.object({ type: z.literal("answer"), id: requestId, request: z.unknown() }).strict(),
  z.strictObject({ type: z.literal("chat-focus"), id: requestId, chats: RemoteChatFocusSchema }),
  z.object({ type: z.literal("resume"), id: requestId, bootId: uuid.optional(), cursor: z.unknown().optional() }).strict(),
  /** The controller's own unanswered prompts as the host holds them now, with their original deadlines. */
  z.object({ type: z.literal("pending"), id: requestId }).strict(),
  /**
   * Instead of a resume: the host's current state (workspaces, chats, their
   * transcripts and this controller's prompts) with the cursor it reflects.
   * Events after that cursor are then delivered live, so none is missed or
   * delivered twice.
   */
  z.object({ type: z.literal("snapshot"), id: requestId }).strict(),
  PreviewAppFrameSchema,
]);
type ControllerFrame = z.infer<typeof ControllerFrameSchema>;

const samePrincipal = (a: RemotePrincipal, b: RemotePrincipal) =>
  a.hostId === b.hostId && a.profileId === b.profileId && a.controllerId === b.controllerId && a.grantEpoch === b.grantEpoch;

/** The read a session negotiates with (`REMOTE_SESSION_CAPABILITIES_READ`); it names no destination. */
const CapabilitiesReadSchema = z.object({
  principal: RemotePrincipalSchema,
  operation: z.literal(REMOTE_SESSION_CAPABILITIES_READ),
  params: z.unknown(),
}).strict();
const isCapabilitiesRead = (request: unknown) =>
  (request as { operation?: unknown } | null)?.operation === REMOTE_SESSION_CAPABILITIES_READ;
/** The read for the controller's Relay recovery pass (`REMOTE_RELAY_RECOVERY_PASS_READ`), answered by the host's Relay listener. */
const RecoveryPassReadSchema = z.object({
  principal: RemotePrincipalSchema,
  operation: z.literal(REMOTE_RELAY_RECOVERY_PASS_READ),
  params: RemoteRelayRecoveryPassParamsSchema,
}).strict();
const isRecoveryPassRead = (request: unknown) =>
  (request as { operation?: unknown } | null)?.operation === REMOTE_RELAY_RECOVERY_PASS_READ;

/** The read of what the host can do (`REMOTE_OPERATION_CATALOG_READ`); it names no destination. */
const CatalogReadSchema = z.strictObject({
  principal: RemotePrincipalSchema, operation: z.literal(REMOTE_OPERATION_CATALOG_READ), params: z.strictObject({}).optional(),
});
const isCatalogRead = (request: unknown) => (request as { operation?: unknown } | null)?.operation === REMOTE_OPERATION_CATALOG_READ;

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
  if ((runtime.mode & 0o002) || ((runtime.mode & 0o020) && !groupWriteIsPrivate(runtime)))
    throw new RemoteHostSocketError("The host profile's runtime directory is writable by other users. Run chmod 700 on it, then try again.");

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
  /** First admitted session and last disconnect of each device. */
  connectionChanged?(controllerId: string, connected: boolean): void;
  directory?: Pick<import("../host/host-directory").HostDirectory, "frame" | "refusal">;
  adapter: Pick<HostAdapter, "operate" | "status" | "read" | "answer" | "pendingRequests" | "promptLive" | "prepareSnapshot"> & Partial<Pick<HostAdapter, "relaySlow" | "viewsChanged" | "supportsAuthority" | "eventAllowed" | "promptRecipient" | "keepsApprovals" | "mayPrepareRepositories" | "operationCatalog" | "workspaceRevision" | "openHistory" | "openHandouts" | "openPreviews" | "relayed">>;
  /** The host administrator's repository approval, checked again at every delivery. */
  repositoryApproved(repositoryId: string): boolean;
  /** The host's current binding for a remote workspace id. */
  binding(workspaceId: string): RemoteWorkspaceBinding | undefined;
  now?: () => number;
  replayLimit?: number;
  /** How long a new connection has to send its first frame (the introduction, or the fixture hello). */
  handshakeTimeoutMs?: number;
  /** How long an ended session's last frame may take to flush before the socket is destroyed. */
  closeFlushMs?: number;
  /**
   * How controllers are admitted. `fixture` (the default) is gate 1's issued
   * credential hello, for the test harness. `device` is the device-key
   * handshake and pairing, enabled only by the fixture harness or the dev
   * flag until reviewed. A device host refuses the fixture hello and a
   * fixture host refuses introductions, so neither is negotiated down to.
   */
  admission?: { kind: "fixture" } | DeviceAdmission;
  /**
   * What sessions may negotiate (`HOST_SESSION_CAPABILITIES` by default).
   * Null only where a test stands in for a host from before negotiation:
   * the request then reaches the adapter, which doesn't know it.
   */
  sessionCapabilities?: readonly RemoteSessionCapability[] | null;
}

export interface DeviceAdmission {
  /** Only the development harness supplies this second, v4-only listener. */
  relay?: ControllerListener;
  /** The app's engine admits only the paired Relay channel. */
  relayOnly?: true;
  kind: "device";
  signer: RemoteDeviceSigner;
  pairings: Pick<HostPairings, "open" | "confirm" | "cancel">;
  nonce?: () => string;
  crypto?: RemoteCryptoSuite;
  newId?: () => string;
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

interface ControlEndpoint {
  readonly writableLength: number;
  /** With what the other side hasn't confirmed yet. */
  readonly onTheWay?: number;
  /** On a connection that carries several lines: what waits here to leave on all of them. */
  readonly shared?: number;
  readonly writableEnded: boolean;
  readonly destroyed: boolean;
  write(frame: Buffer): void;
  writeControl(frame: Buffer): void;
  end(last?: Buffer): void;
  destroy(): void;
  once(event: "close", notify: () => void): void;
}

type Endpoint = Socket | ControlEndpoint;
type SignedEnd = (reason: RemoteAccessEndedReason) => RemoteAccessEnded | { body: object; signature: string };

const destinationOf = (request: ControllerFrame): unknown =>
  "request" in request ? (request.request as { destination?: { workspaceId?: unknown } | null } | null | undefined)?.destination?.workspaceId : undefined;

/** The direct host owns sessions and replay. An optional private listener
 * authenticates devices and supplies the channel-bound termination proof. */
export interface ControllerSessionHost {
  relaySlow?(slow: boolean): void;
  /** One more record of so many bytes went over the Relay. */
  relayed?(bytes: number): void;
  hostId: string;
  profileId: string;
  bootId: string;
  runtimeDir: string;
  signer: RemoteDeviceSigner;
  now(): number;
  admitted(socket: ControlEndpoint, principal: RemotePrincipal, end: SignedEnd): (frame: unknown) => void;
}

export interface ControllerListener {
  /** The host serves without its local controller socket when that socket cannot open. */
  readonly localOptional?: boolean;
  listen(host: ControllerSessionHost): Promise<void>;
  offer(principal: RemotePrincipal, transcript: string, proof: { nonce: string; signature: string }, current: () => boolean): Promise<unknown>;
  /** This controller's new Relay recovery pass, or `current` for the one it holds; absent where the listener issues none. */
  recoveryPass?(principal: RemotePrincipal, current: () => boolean, held?: string): Promise<unknown>;
  stop(): Promise<void>;
}

type Session = {
  history?: StoredChatHistory;
  /** Set while this app carries work for agents here. */
  handouts?: ReturnType<NonNullable<HostAdapter["openHandouts"]>>;
  /** Set once this app asked to open pages that run here. */
  previews?: ReturnType<NonNullable<HostAdapter["openPreviews"]>>;
  socket: Endpoint;
  principal: RemotePrincipal;
  /** The version this connection negotiated: the fixture hello's, or the signed device-key challenge's. */
  version: number;
  /** Refusals go out structured, or as the fixed version 2 text, decided once at admission. */
  structuredRefusals: boolean;
  /**
   * Speaks agent sessions (`remote-refusals.ts`): rich updates, `AGENT_SIGN_IN`
   * and `lastSignIn`. Admitted false; set only by the controller announcing
   * it with `session.capabilities` before the session resumes or asks for a
   * snapshot (`negotiate`), never from `version`. The one source for every
   * projection on this connection.
   */
  agentSessions: boolean;
  /** How often this session sent `session.capabilities`. */
  negotiated?: number;
  authority?: boolean;
  /** Workspaces it was shown, each under the revision it was shown at. */
  shown?: Map<string, string>;
  transcriptBinding?: boolean;
  /** Negotiated `relay-recovery`: it may read its controller's recovery pass. */
  relayRecovery?: boolean;
  /** Announced `repository-preparation`: whether it may use it is read from the grant each time. */
  repositoryPreparation?: boolean;
  /** Negotiated `grant-updates`: told of every change that keeps the grant's epoch. */
  grantUpdates?: boolean;
  operationCatalog?: boolean;
  /** Negotiated `publish-requests`. */
  publishRequests?: boolean;
  /** Negotiated `questions`. */
  questions?: boolean;
  /** Negotiated `permission-options`. */
  permissionOptions?: boolean;
  /** Negotiated `chat-rewinds`. */
  chatRewinds?: boolean;
  interruptions?: boolean;
  chatFocus?: boolean;
  focused?: Set<string>;
  deferred?: Map<string, string>;
  /** Negotiated `agent-modes`. */
  agentModes?: boolean;
  /** Receives events only after it resumed or started fresh. */
  live: boolean;
  inFlight: number;
  /** Set the moment the session ends: nothing more is sent on it, results of work it started included. */
  ended: boolean;
  /** A snapshot is being prepared; a second one, or a resume, waits for it. */
  snapshotting?: boolean;
  /** Fires at the grant's expiry, so an idle session is told without sending another request. */
  expiryTimer: ReturnType<typeof setTimeout> | null;
  /** Device sessions only: a signed access-ended bound to this connection's handshake. */
  accessEnded?: SignedEnd;
  /** Consumed once. Only an authenticated direct connection can add another carrier. */
  directTranscript?: string;
};

export type RemoteResumeResult =
  | { ok: true; result: { bootId: string; cursor: RemoteEventCursor; replayed: number } }
  | { ok: false; reason: string };

export class RemoteHostTransport {
  private server: Server | null = null;
  private location: ControllerSocketLocation | null = null;
  private readonly pending = new Set<Endpoint>();
  private readonly sessions = new Map<string, Set<Session>>();
  /** Ended sessions' sockets, tracked until their close event so stop can still destroy them. */
  private readonly closing = new Map<Endpoint, ReturnType<typeof setTimeout>>();
  private readonly streams = new Map<string, Stream>();
  /** Accepted adapter work, tracked apart from the socket that asked for it: a disconnect never cancels it, and stop waits for it. */
  private readonly outstanding = new Set<Promise<void>>();
  private admitting = false;
  private pausedUntil = 0;

  /** Reserve a short quiet period for the local supervisor to stop us.
   * A launcher that disappears cannot strand the service in this state. */
  prepareUpdate(idle: () => boolean): boolean {
    if (!this.admitting || this.outstanding.size || !idle()) return false;
    this.pausedUntil = performance.now() + 30_000;
    return true;
  }
  private unsubscribe: (() => void) | null = null;
  private readonly now: () => number;
  private readonly replayLimit: number;
  private transfers?: TransferPacer;
  private dailySlow = false;
  private monthly?: ChatSlots;
  onChatView?: () => void;

  showingChat(): boolean {
    for (const peers of this.sessions.values()) for (const session of peers)
      if (session.live && !session.ended && session.focused?.size !== 0) return true;
    return false;
  }

  chatShare(share?: ChatShare) {
    if (!share) this.monthly = undefined;
    else if (this.monthly) this.monthly.set(share);
    else this.monthly = new ChatSlots(share);
    // A Mac that stores its own chats sends history cursors instead of agent updates.
    for (const peers of this.sessions.values()) for (const session of peers) session.history?.pace(this.monthly);
    const slow = this.dailySlow || !!share;
    if (!slow) this.transfers = undefined;
    else this.transfers ??= new TransferPacer(RELAY_TRANSFER_PACE, Date.now, undefined, () => true);
    if (share) this.deps.adapter.relaySlow?.(true, share);
    else this.deps.adapter.relaySlow?.(slow);
  }

  private viewsChanged() {
    this.deps.adapter.viewsChanged?.();
    this.onChatView?.();
  }
  private readonly handshakeTimeoutMs: number;
  private readonly closeFlushMs: number;

  constructor(private readonly deps: RemoteHostTransportDeps) {
    this.now = deps.now ?? Date.now;
    this.replayLimit = Math.max(1, deps.replayLimit ?? REMOTE_REPLAY_LIMIT);
    this.handshakeTimeoutMs = deps.handshakeTimeoutMs ?? REMOTE_INTRODUCTION_TIMEOUT_MS;
    this.closeFlushMs = deps.closeFlushMs ?? CLOSE_FLUSH_MS;
  }

  /** The socket path once started. */
  get socketPath(): string | null {
    return this.location?.socketPath ?? null;
  }

  private async startDirect(): Promise<void> {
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
  }

  async start(): Promise<void> {
    if (this.server || this.admitting) return;
    const device = this.deps.admission;
    if (device?.kind === "device" && device.relayOnly) {
      if (!device.relay) throw new RemoteHostSocketError("Missing Relay listener.");
    } else if (device?.kind !== "device" || !device.relay?.localOptional) await this.startDirect();
    // Windows has no private Unix socket. Elsewhere a folder that cannot hold one never stops a Relay host.
    else if (process.platform !== "win32") await this.startDirect().catch(() => undefined);
    this.unsubscribe = this.deps.authority.onChange(controllerId => this.grantChanged(controllerId));
    if (device?.kind === "device" && device.relay) {
      const { hostId, profileId, bootId, runtimeDir } = this.deps;
      try {
        await device.relay.listen({
          hostId, profileId, bootId, runtimeDir, signer: device.signer, now: this.now,
          relaySlow: slow => {
            this.dailySlow = slow;
            if (!this.monthly) this.chatShare();
          },
          relayed: bytes => this.deps.adapter.relayed?.(bytes),
          admitted: (socket, principal, accessEnded) => {
            if (!this.admitting || socket.destroyed || principal.hostId !== hostId || principal.profileId !== profileId ||
                !remoteGrantStanding(this.deps.authority.grant(principal.controllerId), principal, this.now()).ok)
              throw new Error("relay-not-admitted");
            const session: Session = {
              socket, principal, accessEnded, version: 4, structuredRefusals: true, agentSessions: false, live: false,
              inFlight: 0, ended: false, expiryTimer: null,
            };
            this.register(session);
            socket.once("close", () => {
              session.ended = true;
              this.unregister(session);
            });
            return frame => this.dispatch(session, frame);
          },
        });
      } catch (error) {
        await this.stop();
        throw error;
      }
    }
    this.admitting = true;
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
    for (const set of [...this.sessions.values()]) for (const session of [...set]) {
      this.unregister(session);
      session.ended = true;
      session.socket.destroy();
    }
    this.sessions.clear();
    // A half-open peer never finishes a graceful close; nothing outlives stop.
    for (const [socket, timer] of this.closing) {
      clearTimeout(timer);
      socket.destroy();
    }
    this.closing.clear();
    const server = this.server;
    const location = this.location;
    this.server = null;
    this.location = null;
    try {
      try {
        if (this.deps.admission?.kind === "device") await this.deps.admission.relay?.stop();
      } finally {
        if (server) await new Promise<void>(resolve => server.close(() => resolve()));
        if (location) removePrivateSocket(location.socketPath);
      }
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
    if (!this.admitting) return;
    const approved = this.approvalOnce();
    if (!this.stillApplies(scope, event, routing, approved)) return;
    if (!this.promptCurrent(event, this.now())) return;
    for (const controllerId of this.deps.authority.activeControllerIds()) {
      const grant = this.deps.authority.grant(controllerId);
      if (!grant) continue;
      const principal = principalOf(grant);
      let recipient = scope;
      if (isPrompt(scope)) {
        if (event.kind !== "permission" && event.kind !== "question") continue;
        if (this.deps.adapter.promptRecipient) {
          if (!this.deps.adapter.promptRecipient(principal, event.requestId)) continue;
          recipient = { ...scope, turnOwnerId: controllerId };
        } else if (routing.turnGrantEpoch !== grant.epoch) continue;
      }
      if (!remoteEventVisible(grant, principal, recipient, this.now()).ok) continue;
      if (this.deps.adapter.eventAllowed?.(principal, scope, routing.workspaceId) === false) continue;
      const current = this.deps.authority.grant(controllerId);
      const now = this.now();
      if (!remoteEventVisible(current, principal, recipient, now).ok || !this.promptCurrent(event, now)) continue;
      const stream = this.stream(controllerId, grant.epoch);
      const entry: Entry = { sequence: stream.next++, grantEpoch: grant.epoch, scope: recipient, event, routing };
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
    // Until admitted, a frame may be no larger than an introduction, checked from its header.
    const decoder = new RemoteFrameDecoder(MAX_REMOTE_INTRODUCTION_BYTES);
    let session: Session | null = null;
    const device = this.deps.admission?.kind === "device" ? this.deviceConnection(socket) : null;
    const timer = setTimeout(() => socket.destroy(), this.handshakeTimeoutMs);
    timer.unref?.();
    const drop = () => {
      clearTimeout(timer);
      device?.closed();
      this.pending.delete(socket);
      // A disconnect only unregisters the session. Turns it started keep
      // running and its pending prompts keep their original expiry.
      if (session) this.unregister(session);
    };
    socket.on("close", drop);
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      try {
        decoder.append(chunk);
        for (let next = decoder.next(); next; next = decoder.next()) {
          if (socket.destroyed) return;
          if (session) {
            this.dispatch(session, next.frame);
            continue;
          }
          if (device) {
            clearTimeout(timer);
            session = device.frame(next.frame, next.bytes);
          } else {
            session = this.admit(socket, next.frame);
            if (!session) {
              socket.destroy();
              return;
            }
            clearTimeout(timer);
          }
          if (session) decoder.limit = MAX_BRIDGE_FRAME_BYTES;
        }
      } catch {
        socket.destroy();
      }
    });
  }

  /**
   * One connection's device-key admission: introduction, challenge, then a
   * hello (admit) or a pairing request. Anything unexpected closes the
   * connection; nothing is written to a controller that has not proved it
   * holds a key the host registered or is asking to pair.
   */
  private deviceConnection(socket: Socket): { frame: (frame: unknown, bytes: number) => Session | null; closed: () => void } {
    const admission = this.deps.admission as DeviceAdmission;
    const handshake = new HostHandshake({
      identity: {
        hostId: this.deps.hostId, profileId: this.deps.profileId, bootId: this.deps.bootId,
        hostKey: admission.signer.publicKey, versions: REMOTE_DEVICE_KEY_VERSIONS,
      },
      signer: admission.signer,
      // Revoked controllers keep their key, so they can be told their access ended.
      registeredKey: controllerId => this.deps.authority.deviceKey(controllerId),
      now: this.now,
      ...(admission.nonce ? { nonce: admission.nonce } : {}),
      ...(admission.crypto ? { crypto: admission.crypto } : {}),
    });
    let phase: "introduce" | "challenged" | "pairing" | "done" = "introduce";
    let mode: "admit" | "pair" = "admit";
    let challengeTimer: ReturnType<typeof setTimeout> | null = null;
    let pairing: { pairingId: string; handle: Extract<HostPairing, { ok: true }> } | null = null;
    const finish = () => {
      phase = "done";
      if (challengeTimer) clearTimeout(challengeTimer);
      challengeTimer = null;
    };
    // An invalid frame gets no bytes back: the socket is gone before a pairing it ends can answer.
    const fail = (): null => {
      finish();
      socket.destroy();
      if (pairing) admission.pairings.cancel(pairing.pairingId);
      return null;
    };
    // Every terminal answer (a pairing verdict, or access ended before
    // admission) closes through the same bounded flush as an ended session.
    const endWith = (...frames: unknown[]) => {
      finish();
      this.closeAfter(socket, frames);
    };

    const frame = (value: unknown, bytes: number): Session | null => {
      switch (phase) {
        case "introduce": {
          const challenge = handshake.introduce(value, bytes);
          if (!challenge) return fail();
          mode = (value as { mode: "admit" | "pair" }).mode;
          phase = "challenged";
          // The challenge's own lifetime, apart from the introduction timeout and the pairing deadline.
          challengeTimer = setTimeout(() => socket.destroy(), Math.max(0, challenge.expiresAt - this.now()));
          challengeTimer.unref?.();
          socket.write(encodeRemoteFrame(challenge));
          return null;
        }
        case "challenged":
          if (challengeTimer) clearTimeout(challengeTimer);
          challengeTimer = null;
          return mode === "admit" ? this.deviceHello(socket, handshake, value, fail, endWith, finish) : startPairing(value);
        case "pairing": {
          if (!pairing) return fail();
          const decision = pairing.handle.decision(pairing.pairingId, value);
          if (!decision.ok) return fail();
          if (decision.kind === "cancel") admission.pairings.cancel(pairing.pairingId);
          else admission.pairings.confirm(pairing.pairingId);
          return null;
        }
        default:
          return fail();
      }
    };

    const startPairing = (value: unknown): null => {
      const handle = handshake.pairRequest(value);
      if (!handle.ok) return fail();
      const existing = this.deps.authority.byDeviceKey(handle.controllerKey);
      const newId = admission.newId ?? randomUUID;
      if (existing) {
        // The approval committed but its verdict was lost: the same key, proved
        // again, learns its registration as it stands now. A revoked, expired or
        // otherwise lapsed grant is refused; the controller needs a fresh pairing.
        const pairingId = newId();
        const current = existing.revokedAt === undefined ? this.deps.authority.grant(existing.controllerId) : undefined;
        const standing = current && current.controllerId === existing.controllerId &&
          remoteGrantStanding(current, principalOf(current), this.now()).ok;
        const verdict = current && standing && (handle.takesEmptyGrant || Object.keys(current.repositories).length)
          ? { kind: "approved" as const, controllerId: current.controllerId, grant: grantSummary(current) }
          : { kind: "refused" as const };
        endWith(handle.offer(pairingId, this.now() + REMOTE_PAIRING_TTL_MS), handle.verdict(pairingId, verdict));
        return null;
      }
      const opened = admission.pairings.open(
        {
          controllerKey: handle.controllerKey, controllerName: handle.controllerName, takesEmptyGrant: handle.takesEmptyGrant,
          comparisonCode: id => handle.comparisonCode(id),
        },
        (final: PairingFinal) => {
          if (socket.destroyed) return;
          endWith(handle.verdict(opened.ok ? opened.pairingId : "", final));
        },
      );
      if (!opened.ok) {
        const pairingId = newId();
        endWith(handle.offer(pairingId, this.now() + REMOTE_PAIRING_TTL_MS), handle.verdict(pairingId, { kind: "refused" }));
        return null;
      }
      pairing = { pairingId: opened.pairingId, handle };
      phase = "pairing";
      socket.write(encodeRemoteFrame(handle.offer(opened.pairingId, opened.expiresAt)));
      return null;
    };

    return {
      frame,
      // A controller that disconnects mid-pairing has cancelled it.
      closed: () => {
        if (pairing && phase === "pairing") admission.pairings.cancel(pairing.pairingId);
        finish();
      },
    };
  }

  /**
   * A verified hello. A controller whose access ended (revoked, or its grant
   * lapsed) gets a signed access-ended bound to this handshake and no session.
   */
  private deviceHello(
    socket: Socket, handshake: HostHandshake, value: unknown,
    fail: () => null, endWith: (...frames: unknown[]) => void, finish: () => void,
  ): Session | null {
    const admitted = handshake.hello(value);
    if (!admitted.ok) return fail();
    const record = this.deps.authority.byDeviceKey(admitted.controllerKey);
    if (!record || record.controllerId !== admitted.controllerId) return fail();
    if (record.revokedAt !== undefined) {
      endWith(admitted.accessEnded("revoked"));
      return null;
    }
    const grant = this.deps.authority.grant(admitted.controllerId);
    const principal = grant && principalOf(grant);
    // Approval refuses such a pairing, so only a device put back on an older version gets here.
    if (grant && admitted.version < REMOTE_EMPTY_GRANT_VERSION && !Object.keys(grant.repositories).length) {
      endWith(admitted.accessEnded("grant-changed"));
      return null;
    }
    if (!grant || !principal || !remoteGrantStanding(grant, principal, this.now()).ok) {
      endWith(admitted.accessEnded("expired"));
      return null;
    }
    finish();
    const session: Session = {
      socket, principal, version: admitted.version, structuredRefusals: speaksStructuredRefusals("device", admitted.version), agentSessions: false,
      live: false, inFlight: 0, ended: false, expiryTimer: null, accessEnded: admitted.accessEnded,
      directTranscript: admitted.transcript,
    };
    this.register(session);
    this.send(session, admitted.welcome({ principal, grant: grantSummary(grant) }));
    return session;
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

    const session: Session = {
      socket, principal, version: negotiated.version, structuredRefusals: speaksStructuredRefusals("fixture", negotiated.version), agentSessions: false,
      live: false, inFlight: 0, ended: false, expiryTimer: null,
    };
    this.register(session);
    this.send(session, {
      type: "welcome",
      hello: { protocol: REMOTE_PROTOCOL, versions: [...REMOTE_HOST_VERSIONS], hostId: this.deps.hostId, profileId: this.deps.profileId },
      version: negotiated.version,
      bootId: this.deps.bootId,
      principal,
    });
    return session;
  }

  private register(session: Session): void {
    this.pending.delete(session.socket);
    let set = this.sessions.get(session.principal.controllerId);
    if (!set) this.sessions.set(session.principal.controllerId, set = new Set());
    set.add(session);
    if (set.size === 1) this.deps.connectionChanged?.(session.principal.controllerId, true);
    this.armExpiry(session);
  }

  /** At the grant's expiry an idle session ends, with its signed reason, without waiting for a request. */
  private armExpiry(session: Session): void {
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
    if (session.ended) return;
    const expiresAt = this.deps.authority.grant(session.principal.controllerId)?.expiresAt;
    if (expiresAt === undefined) return;
    session.expiryTimer = setTimeout(() => {
      session.expiryTimer = null;
      if (session.ended) return;
      if (!this.standing(session)) this.endSession(session);
      else this.armExpiry(session);
    }, Math.min(MAX_TIMER_MS, Math.max(1, expiresAt - this.now())));
    session.expiryTimer.unref?.();
  }

  private unregister(session: Session): void {
    session.history?.close();
    session.history = undefined;
    session.handouts?.close();
    session.handouts = undefined;
    session.previews?.close();
    session.previews = undefined;
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.expiryTimer = null;
    const set = this.sessions.get(session.principal.controllerId);
    if (!set?.delete(session)) return;
    if (session.live && session.focused?.size !== 0) this.viewsChanged();
    if (!set.size) {
      this.sessions.delete(session.principal.controllerId);
      this.deps.connectionChanged?.(session.principal.controllerId, false);
    }
  }

  private standing(session: Session): boolean {
    return remoteGrantStanding(this.deps.authority.grant(session.principal.controllerId), session.principal, this.now()).ok;
  }

  private dispatch(session: Session, frame: unknown): void {
    // An ended session's socket is only flushing its last frame: later frames start nothing.
    if (session.ended) return;
    const parsed = ControllerFrameSchema.safeParse(frame);
    // A frame outside the protocol, an administration request included, ends the connection.
    const urgent = parsed.success && (parsed.data.type === "answer" ||
      (parsed.data.type === "operate" && (parsed.data.request as { operation?: string } | null)?.operation === "AGENT_CANCEL"));
    // Bytes of pages are no requests: they take no request's place and wait for none.
    const pages = parsed.success && parsed.data.type === "preview";
    if (!this.admitting || !parsed.success || (!pages && session.inFlight >= MAX_IN_FLIGHT + (urgent ? CONTROL_RESERVE : 0))) {
      session.socket.destroy();
      return;
    }
    if (!this.standing(session)) {
      this.endSession(session);
      return;
    }
    const request = parsed.data;
    if (request.type === "preview") {
      // An app that never asked to open any says nothing of them.
      if (session.previews) session.previews.take(request.parts);
      else session.socket.destroy();
      return;
    }
    if (performance.now() < this.pausedUntil) {
      this.send(session, { type: "result", id: request.id, result: { ok: false, reason: "not-available" } });
      return;
    }
    if (request.type === "read" && this.deps.sessionCapabilities !== null && isCapabilitiesRead(request.request)) {
      // Answered in order, before any resume or snapshot after it, so the session's flag is set before anything is projected.
      this.send(session, { type: "result", id: request.id, result: this.negotiate(session, request.request) });
      // The grant can have changed since the welcome that named it.
      this.sendGrant(session);
      return;
    }
    const reason = this.deps.directory && (!session.authority ? "update-required" : this.deps.directory.refusal(session.principal.controllerId));
    if (reason) {
      this.send(session, { type: "result", id: request.id, result: { ok: false, reason } });
      return;
    }
    if (request.type === "chat-focus") {
      if (!session.chatFocus) {
        this.send(session, { type: "result", id: request.id, result: { ok: false, reason: "not-available" } });
        return;
      }
      // The acknowledgement and the change share one ordered step with live delivery and replay.
      session.focused = request.chats ? new Set(request.chats.map(c => c.workspaceId + "/" + c.chatId)) : undefined;
      session.history?.focus(session.focused);
      if (session.live) this.viewsChanged();
      if (!session.focused) session.deferred = undefined;
      else for (const key of session.focused) session.deferred?.delete(key);
      this.send(session, { type: "result", id: request.id, result: { ok: true, result: true } });
      return;
    }
    if (request.type === "resume") {
      this.send(session, { type: "result", id: request.id, result: this.resume(session, request) });
      return;
    }
    if (request.type === "snapshot") {
      if (session.live || session.snapshotting) {
        this.send(session, { type: "result", id: request.id, result: { ok: false, reason: "invalid-request" } });
        return;
      }
      session.snapshotting = true;
      session.inFlight += 1;
      const work: Promise<void> = this.snapshot(session, request.id)
        .catch(() => {
          if (!session.ended) this.send(session, { type: "result", id: request.id, result: { ok: false, reason: "failed" } });
        })
        .finally(() => {
          session.inFlight -= 1;
          session.snapshotting = false;
          this.outstanding.delete(work);
        });
      this.outstanding.add(work);
      return;
    }
    session.inFlight += 1;
    const work: Promise<void> = this.route(session, request)
      .catch((): HostResult => ({ ok: false, reason: "failed" }))
      .then(result => {
        session.inFlight -= 1;
        // The work settles whatever became of the session; an ended one hears nothing after its last frame.
        if (session.ended) return;
        this.noteShown(session, result, destinationOf(request));
        this.send(session, { type: "result", id: request.id, result }, urgent);
      })
      .finally(() => this.outstanding.delete(work));
    this.outstanding.add(work);
  }

  /** Every request reaches the host adapter, which authorizes it again; the session's principal is the authenticated one. */
  private async route(session: Session, request: Exclude<ControllerFrame, { type: "resume" | "snapshot" | "chat-focus" | "preview" }>): Promise<HostResult> {
    if (this.transfers && "writeControl" in session.socket && (request.type === "operate" || request.type === "read")) {
      const call = request.request as { operation?: string; params?: { maxBytes?: number; encoding?: string } } | null;
      const upload = request.type === "operate" && (call?.operation === "checkout.upload" || call?.operation === "chats.attach");
      const download = request.type === "read" && (call?.operation === "checkout.read" || call?.operation === "chats.attachment");
      const chunk = upload ? (request.params as { base64?: string } | null)?.base64 : undefined;
      const asked = download ? call?.params?.maxBytes ?? (call?.params?.encoding === "base64" ? DEFAULT_BINARY_READ_BYTES : 0) : 0;
      const bytes = typeof chunk === "string" ? chunk.length + 4096 : typeof asked === "number" && asked > 0 ? wireBytes(asked) : 0;
      if (bytes) {
        await this.transfers.take(bytes);
        if (!this.admitting || session.ended || session.socket.destroyed || !this.standing(session)) return { ok: false, reason: "not-available" };
      }
    }
    switch (request.type) {
      case "relay-pass": {
        const { admission } = this.deps;
        const transcript = session.directTranscript;
        if (!transcript || admission?.kind !== "device" || !admission.relay)
          return Promise.resolve({ ok: false, reason: "not-available" });
        session.directTranscript = undefined;
        const current = () => this.admitting && !session.ended && !session.socket.destroyed && this.standing(session);
        return admission.relay.offer(session.principal, transcript, request, current)
          .then(result => current() ? { ok: true, result } as const : { ok: false, reason: "not-available" } as const);
      }
      case "pending":
        return this.deps.adapter.pendingRequests(session.principal).then(result => requestsForSession(result, this.requestForms(session)));
      case "operate": {
        const refused = operationForSession(request.request, session.agentSessions, this.prepares(session), session.authority);
        return refused ? Promise.resolve(refused) : this.deps.adapter.operate(
          session.principal, request.request, request.params, request.expectedBindingGeneration, !!session.authority,
        ).then(result => resultForSession(request.request, result, !!session.authority));
      }
      case "status": {
        const refused = operationForSession(request.request, session.agentSessions, this.prepares(session), session.authority);
        return refused ? Promise.resolve(refused) : this.deps.adapter.status(session.principal, request.request, request.params, !!session.authority)
          .then(result => resultForSession(request.request, result, !!session.authority, true));
      }
      case "read": {
        if (isRecoveryPassRead(request.request)) return this.recoveryPass(session, request.request);
        if (isCatalogRead(request.request)) return Promise.resolve(this.catalog(session, request.request));
        const refused = operationForSession(request.request, session.agentSessions, this.prepares(session), session.authority);
        if (request.includeTranscriptBinding && !session.transcriptBinding)
          return Promise.resolve({ ok: false, reason: "not-available" });
        const name = (request.request as { operation?: unknown } | null)?.operation;
        if (!refused && session.live && !session.history && (name === "chats.history" || name === "chats.historyChanges")) {
          session.history = this.deps.adapter.openHistory?.(event => {
            if (session.ended || !session.live || !this.standing(session)) return;
            // The cursor belongs only to this connection. A reconnect opens a fresh history window.
            const principal = session.principal;
            const stream = this.stream(principal.controllerId, principal.grantEpoch);
            this.send(session, { type: "event", cursor: this.cursor(principal, stream.next++), event });
          }, session.agentSessions && session.interruptions);
          session.history?.focus(session.focused);
          if (this.monthly) session.history?.pace(this.monthly);
        }
        if (!refused && session.live && typeof name === "string" && name.startsWith("handout.")) {
          // Only a connection that asks hears of handouts: an app from before would drop its line at such a frame.
          session.handouts ??= this.deps.adapter.openHandouts?.(session.principal, frame => {
            if (!session.ended && session.live && this.standing(session)) this.send(session, frame);
          });
          return Promise.resolve(session.handouts?.read(request.request) ?? { ok: false, reason: "not-available" });
        }
        if (!refused && session.live && name === "previews.open") {
          // As with handouts, only an app that asks hears of them.
          session.previews ??= this.deps.adapter.openPreviews?.(session.principal, {
            send: parts => { if (session.live && this.standing(session)) this.send(session, { type: "preview", parts } satisfies PreviewHostFrame); },
            room: () => previewRoom(session.socket),
            relayed: "writeControl" in session.socket,
          });
          return Promise.resolve(session.previews?.read(request.request) ?? { ok: false, reason: "not-available" });
        }
        if (refused) return refused;
        const pace = name === "PTY_LIST" && "writeControl" in session.socket ? this.transfers : undefined;
        let sent: (() => void) | undefined;
        const answer = pace ? new Promise<void>(resolve => { sent = resolve; }) : undefined;
        try {
          const result = await this.deps.adapter.read(session.principal, request.request, request.includeTranscriptBinding, session.history, session.chatRewinds, answer);
          if (pace && result.ok) {
            const bytes = fullTerminalBytes(result.result);
            if (bytes) {
              await pace.take(bytes);
              if (!this.admitting || session.ended || session.socket.destroyed || !this.standing(session)) return { ok: false, reason: "not-available" };
            }
          }
          return readForSession(request.request, result, session.structuredRefusals, session.agentSessions, session.authority, session.agentModes, session.interruptions);
        } finally { sent?.(); }
      }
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

  /**
   * The engine half of the snapshot runs first; then, in one synchronous
   * step, the host's own state is captured, the cursor is taken, the result
   * is written and the session goes live. An event published before that step
   * is in the snapshot and below the cursor; one published after it is above
   * the cursor and delivered live.
   */
  private async snapshot(session: Session, id: string): Promise<void> {
    const failed = (reason: string) => this.send(session, { type: "result", id, result: { ok: false, reason } });
    // Membership that moved between collection and capture: collect again.
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
      const prepared = await this.deps.adapter.prepareSnapshot(session.principal, session.chatRewinds);
      if (session.ended) return;
      if (!prepared.ok) {
        failed(prepared.reason);
        return;
      }
      if (session.live || !this.standing(session)) {
        failed(session.live ? "invalid-request" : "stale-grant");
        return;
      }
      const { principal } = session;
      const stream = this.stream(principal.controllerId, principal.grantEpoch);
      const last = stream.next - 1;
      const captured = prepared.capture();
      if (!captured) continue;
      if (!captured.ok) {
        this.send(session, { type: "result", id, result: captured });
        return;
      }
      // The session goes live only on a snapshot that was encoded and
      // written whole; one that can't be leaves it to ask again.
      let frame: Buffer;
      try {
        frame = encodeRemoteFrame({
          type: "result", id,
          result: {
            ok: true,
            result: {
              bootId: this.deps.bootId, cursor: this.cursor(principal, last),
              ...snapshotForSession((requestsForSession(captured, this.requestForms(session)) as { result: object }).result, session.structuredRefusals, session.agentSessions, session.authority, session.focused, session.interruptions),
            },
          },
        });
      } catch {
        failed("failed");
        return;
      }
      this.noteShown(session, captured);
      if (this.write(session, frame)) { session.live = true; this.viewsChanged(); }
      return;
    }
    failed("failed");
  }

  /**
   * Records what the session speaks: each capability it announced that this
   * host implements. Twice per session at most, each adding to what it speaks,
   * and only before it resumes or asks for a snapshot; the answer never names
   * one it didn't announce.
   */
  private negotiate(session: Session, request: unknown): HostResult {
    const parsed = CapabilitiesReadSchema.safeParse(request);
    if (!parsed.success) return { ok: false, reason: "invalid-request" };
    const { principal, params } = parsed.data;
    const own = session.principal;
    if (!samePrincipal(principal, own))
      return { ok: false, reason: "identity-changed" };
    const { negotiated = 0 } = session;
    if (negotiated >= REMOTE_SESSION_CAPABILITY_ROUNDS || session.live || session.snapshotting) return { ok: false, reason: "invalid-request" };
    const announced = RemoteSessionCapabilitiesParamsSchema.safeParse(params);
    if (!announced.success) return { ok: false, reason: "invalid-params" };
    session.negotiated = negotiated + 1;
    const { admission } = this.deps;
    const recovers = admission?.kind === "device" && !!admission.relay?.recoveryPass;
    const offered = this.deps.sessionCapabilities ?? HOST_SESSION_CAPABILITIES;
    const implemented = (this.deps.adapter.supportsAuthority && this.deps.sessionCapabilities === undefined ? [...offered, "authority" as const] : offered)
      .filter(name => name !== "relay-recovery" || recovers)
      .filter(name => name !== "operation-catalog" || !!this.deps.adapter.operationCatalog)
      .filter(name => name !== "repository-preparation" || this.deps.adapter.mayPrepareRepositories?.(own) === true);
    const accepted = acceptedSessionCapabilities(announced.data.announce, implemented);
    session.authority ||= accepted.includes("authority");
    session.agentSessions ||= accepted.includes("agent-sessions");
    session.transcriptBinding ||= accepted.includes("transcript-binding");
    session.relayRecovery ||= accepted.includes("relay-recovery");
    session.repositoryPreparation ||= announced.data.announce.includes("repository-preparation") && offered.includes("repository-preparation");
    session.grantUpdates ||= accepted.includes("grant-updates");
    session.operationCatalog ||= accepted.includes("operation-catalog");
    session.publishRequests ||= accepted.includes("publish-requests");
    session.questions ||= accepted.includes("questions");
    session.agentModes ||= accepted.includes("agent-modes");
    session.permissionOptions ||= accepted.includes("permission-options");
    session.chatFocus ||= accepted.includes("chat-focus");
    session.interruptions ||= accepted.includes("interruptions");
    session.chatRewinds ||= accepted.includes("chat-rewinds");
    return { ok: true, result: { accepted } };
  }

  private catalog(session: Session, request: unknown): HostResult {
    const parsed = CatalogReadSchema.safeParse(request);
    if (!parsed.success) return { ok: false, reason: "invalid-request" };
    if (!samePrincipal(parsed.data.principal, session.principal)) return { ok: false, reason: "identity-changed" };
    const { adapter } = this.deps;
    if (!session.operationCatalog || !adapter.operationCatalog) return { ok: false, reason: "not-available" };
    return { ok: true, result: adapter.operationCatalog() };
  }

  /**
   * A new recovery pass for this session's controller, or `current` for the
   * one it holds, from the host's Relay listener, which checks the device and
   * grant again. Only for a session
   * that negotiated `relay-recovery`, and only for its own principal.
   */
  private async recoveryPass(session: Session, request: unknown): Promise<HostResult> {
    const parsed = RecoveryPassReadSchema.safeParse(request);
    if (!parsed.success) return { ok: false, reason: "invalid-request" };
    const { principal, params: { held } } = parsed.data, own = session.principal;
    if (!samePrincipal(principal, own))
      return { ok: false, reason: "identity-changed" };
    const { admission } = this.deps;
    const relay = admission?.kind === "device" ? admission.relay : undefined;
    if (!session.relayRecovery || !relay?.recoveryPass) return { ok: false, reason: "not-available" };
    const current = () => !session.ended && !session.socket.destroyed && this.standing(session);
    try {
      const result = await relay.recoveryPass(own, current, held);
      return current() ? { ok: true, result } : { ok: false, reason: "not-available" };
    } catch { return { ok: false, reason: "not-available" }; }
  }

  private resume(session: Session, request: Extract<ControllerFrame, { type: "resume" }>): RemoteResumeResult {
    if (session.live || session.snapshotting) return { ok: false, reason: "invalid-request" };
    const { principal } = session;
    const stream = this.stream(principal.controllerId, principal.grantEpoch);
    const last = stream.next - 1;
    const start = (replayed: number): RemoteResumeResult => {
      session.live = true;
      if (session.focused) for (const key of session.focused) session.deferred?.delete(key);
      this.viewsChanged();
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
    // Readers without a selection need the full events. Preserve the former
    // time horizon without shortening the shared log for other readers.
    if (!session.focused) {
      let units = 0, updates = 0;
      for (const { sequence, event, routing } of stream.entries) {
        if (sequence <= from) continue;
        const output = event.kind === "text" || event.kind === "update";
        if (output) updates++;
        units += output ? routing.replayUnits ?? 1 : 1;
        if (updates > MAX_REPLAY_UPDATES || units > this.replayLimit) return { ok: false, reason: "snapshot-required" };
      }
    }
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
    const recipientCurrent = () => {
      if (!isPrompt(entry.scope)) return true;
      if (entry.event.kind !== "permission" && entry.event.kind !== "question") return false;
      return this.deps.adapter.promptRecipient?.(principal, entry.event.requestId) ??
        entry.routing.turnGrantEpoch === principal.grantEpoch;
    };
    if (!recipientCurrent()) return false;
    // Checked before verification too, so an event this controller can't see never costs a Git probe.
    if (this.deps.adapter.eventAllowed?.(principal, entry.scope, entry.routing.workspaceId) === false) return false;
    if (!remoteEventVisible(this.deps.authority.grant(principal.controllerId), principal, entry.scope, this.now()).ok) return false;
    if (!this.stillApplies(entry.scope, entry.event, entry.routing, approved)) return false;
    if (this.deps.adapter.eventAllowed?.(principal, entry.scope, entry.routing.workspaceId) === false) return false;
    const grant = this.deps.authority.grant(principal.controllerId);
    const now = this.now();
    if (!remoteEventVisible(grant, principal, entry.scope, now).ok) return false;
    if (!recipientCurrent() || !this.promptCurrent(entry.event, now)) return false;
    // A content-free hint can overtake a stalled read. Only the ordered
    // event carries prompt details or advances the owner's cursor.
    if (isPrompt(entry.scope) && "writeControl" in session.socket &&
      !this.send(session, { type: "prompt-pending" }, true)) return false;
    // An event this session's version has no form for is skipped like one it can't see.
    if (entry.routing.interruptionOnly && !(session.agentSessions && session.interruptions)) return false;
    const event = eventForSession(entry.event, session.structuredRefusals, session.agentSessions, session.authority, this.requestForms(session));
    if (!event) return false;
    // On a slow line the host records the whole batch before its final marker.
    // An older viewer needs the original events. Replay has its own policy.
    const delivery = session.live && session.chatFocus ? entry.routing.delivery : undefined;
    if (delivery === "history") return false;
    if (session.focused || delivery === "deferred") {
      const { workspaceId, chatId } = entry.event, key = workspaceId + "/" + chatId;
      if (entry.event.kind === "done" || entry.event.kind === "rewound") session.deferred?.delete(key);
      const hidden = !session.live || session.focused?.has(key) === false;
      if ((entry.event.kind === "text" || entry.event.kind === "update") && (hidden || delivery === "deferred")) {
        const { turnId } = entry.event;
        if (hidden) {
          const deferred = session.deferred ??= new Map();
          if (deferred.get(key) === turnId) return false;
          if (deferred.size >= REMOTE_REPLAY_LIMIT) deferred.delete(deferred.keys().next().value!);
          deferred.set(key, turnId);
        }
        this.noteShown(session, null, workspaceId);
        return this.send(session, { type: "event", cursor: this.cursor(principal, entry.sequence),
          event: { kind: "deferred", workspaceId, chatId, turnId } });
      }
    }
    this.noteShown(session, null, entry.routing.workspaceId);
    return this.send(session, { type: "event", cursor: this.cursor(principal, entry.sequence), event });
  }

  /** No eligible reader needs a live stream. Any eligible reader without a selection keeps the original cadence. */
  streamView(scope: RemoteEventScope, workspaceId: string, chatId: string, count?: (copies: number) => void): import("../host/agent-sessions").StreamView {
    let copies = 0, standard = false;
    for (const peers of this.sessions.values()) for (const session of peers) {
      if (!session.live || session.ended) continue;
      const { principal } = session;
      if (!remoteEventVisible(this.deps.authority.grant(principal.controllerId), principal, scope, this.now()).ok ||
        this.deps.adapter.eventAllowed?.(principal, scope, workspaceId) === false) continue;
      if (!session.focused) {
        if (!count) return "standard";
        standard = true;
      } else if (!session.focused.has(workspaceId + "/" + chatId)) continue;
      copies++;
    }
    count?.(copies);
    return standard ? "standard" : copies ? "visible" : "hidden";
  }

  /** Whether somebody who `may` answer has an app open that shows several questions at once. Null while none of theirs is open. */
  showsQuestions(may: (session: RemotePrincipal) => boolean): boolean | null {
    const open = [...this.sessions.values()].flatMap(sessions => [...sessions]).filter(session => session.live && !session.ended && may(session.principal));
    return open.length ? open.some(session => session.questions) : null;
  }

  private requestForms({ principal, publishRequests, questions, permissionOptions, chatRewinds, interruptions }: Session): RequestForms {
    return { publishRequests, questions, chatRewinds, interruptions, permissionOptions: workspaceId => !!permissionOptions && this.deps.adapter.keepsApprovals?.(principal, workspaceId) === true };
  }

  private prepares(session: Session): boolean {
    return !!session.repositoryPreparation && this.deps.adapter.mayPrepareRepositories?.(session.principal) === true;
  }

  workspaceChanged(workspaceId: string, creator?: string): void {
    const { directory, adapter } = this.deps;
    if (!this.admitting || !directory) return;
    const binding = this.deps.binding(workspaceId);
    if (binding && !this.deps.repositoryApproved(binding.repositoryId)) return;
    for (const [controllerId, sessions] of this.sessions) {
      if (controllerId === creator || directory.refusal(controllerId)) continue;
      for (const session of [...sessions]) {
        if (session.ended || !session.authority || !this.standing(session)) continue;
        if (binding) {
          const accessRevision = adapter.workspaceRevision?.(session.principal, workspaceId);
          if (!accessRevision) continue;
          const frame = directory.frame(controllerId, { changed: [{ workspaceId, accessRevision }], removed: [] });
          if (frame.account && this.send(session, frame)) (session.shown ??= new Map()).set(workspaceId, accessRevision);
        } else if (session.shown?.delete(workspaceId)) {
          session.history?.prune();
          this.send(session, directory.frame(controllerId, { changed: [], removed: [workspaceId] }));
        }
      }
    }
  }

  /** A fresh list of people lets this host, and what a device kept of it, last longer. */
  accessRenewed(): void {
    for (const sessions of this.sessions.values()) for (const session of [...sessions]) if (!session.ended && this.standing(session)) this.sendAccess(session);
  }

  /**
   * What this session may do now, and which workspaces it was shown have moved.
   * While the host only can't tell who has access, nothing has: a device hides
   * what it kept then, and must not throw it away.
   */
  private sendAccess(session: Session): void {
    session.history?.prune();
    const { directory, adapter } = this.deps, { controllerId } = session.principal;
    if (!session.authority) return;
    if (!directory) return void this.send(session, { type: "access", machine: null, account: null, expiresInMs: null, changed: [], removed: [] } satisfies RemoteAccessFrame);
    const refusal = directory.refusal(controllerId), changed: RemoteAccessFrame["changed"] = [], removed: string[] = [];
    // A pause is everyone's, and its own answer says so. An app would take a computer that names nobody for a removal.
    if (refusal === "remote-access-paused") return;
    if (refusal === null || refusal === "not-a-member") for (const [workspaceId, was] of session.shown ?? []) {
      const accessRevision = adapter.workspaceRevision?.(session.principal, workspaceId) ?? null;
      if (accessRevision === was) continue;
      if (accessRevision === null) {
        removed.push(workspaceId);
        session.shown!.delete(workspaceId);
      } else {
        changed.push({ workspaceId, accessRevision });
        session.shown!.set(workspaceId, accessRevision);
      }
    }
    do this.send(session, directory.frame(controllerId, { changed: changed.splice(0, 1000), removed: removed.splice(0, 1000) }));
    while (changed.length || removed.length);
  }

  /** Anything that names a workspace shows it: an answer about it, a list, a snapshot, an event. */
  private noteShown(session: Session, result: { ok: boolean; result?: unknown } | null, named?: unknown): void {
    if (!session.authority || result?.ok === false) return;
    const shown = session.shown ??= new Map<string, string>(), body = result?.result as { workspaceId?: unknown; workspaces?: unknown } | null | undefined;
    const rows = Array.isArray(body?.workspaces) ? body.workspaces as { workspaceId?: unknown }[] : [];
    for (const id of [named, body?.workspaceId, ...rows.map(row => row?.workspaceId)]) {
      if (typeof id !== "string" || shown.has(id)) continue;
      const revision = this.deps.adapter.workspaceRevision?.(session.principal, id);
      if (revision) shown.set(id, revision);
    }
  }

  private sendGrant(session: Session): void {
    this.sendAccess(session);
    const grant = session.grantUpdates && this.deps.authority.grant(session.principal.controllerId);
    if (grant) this.send(session, { type: "grant", grant: grantSummary(grant), prepares: this.prepares(session) } satisfies RemoteGrantUpdate);
  }

  /**
   * A grant changed: sessions admitted under an earlier epoch close at once,
   * and its buffered events go. One that keeps its epoch keeps its sessions,
   * which are told what they may do now, unless connections are paused for
   * everyone: then each closes, and its device hears why when it comes back.
   */
  private grantChanged(controllerId: string): void {
    const grant = this.deps.authority.grant(controllerId);
    const now = this.now(), paused = this.deps.directory?.refusal(controllerId) === "remote-access-paused";
    for (const session of [...(this.sessions.get(controllerId) ?? [])]) {
      if (!remoteGrantStanding(grant, session.principal, now).ok) this.endSession(session);
      else if (paused) this.closeSession(session, []);
      else this.sendGrant(session);
    }
    const stream = this.streams.get(controllerId);
    if (stream && (!grant || grant.epoch !== stream.grantEpoch || !remoteGrantStanding(grant, principalOf(grant), now).ok))
      stream.entries = [];
  }

  /**
   * Ends a session whose grant no longer stands. A device session is told why,
   * signed and bound to its handshake, before it closes; a fixture session
   * just closes.
   */
  private endSession(session: Session): void {
    if (session.ended) return;
    const grant = this.deps.authority.grant(session.principal.controllerId);
    const reason: RemoteAccessEndedReason = !grant ? "revoked" : grant.epoch !== session.principal.grantEpoch ? "grant-changed" : "expired";
    const last = session.accessEnded?.(reason);
    // The signed access-ended is the session's last frame.
    this.closeSession(session, last && [last]);
  }

  /** `frames`: its last ones. Without, its connection is cut. */
  private closeSession(session: Session, frames?: readonly unknown[]): void {
    if (session.ended) return;
    session.ended = true;
    session.live = false;
    this.unregister(session);
    if (frames) this.closeAfter(session.socket, frames);
    else session.socket.destroy();
  }

  /**
   * Writes a connection's last frames and closes it. The socket stays tracked
   * until it closes, so stop can still destroy it, and a peer that never
   * finishes the close (half-open, or not reading) is destroyed after a
   * bounded flush.
   */
  private closeAfter(socket: Endpoint, frames: readonly unknown[]): void {
    if (socket.destroyed || this.closing.has(socket)) return;
    let encoded: Buffer[];
    try {
      encoded = frames.map(value => encodeRemoteFrame(value));
    } catch {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), this.closeFlushMs);
    timer.unref?.();
    this.closing.set(socket, timer);
    socket.once("close", () => {
      clearTimeout(timer);
      this.closing.delete(socket);
    });
    const last = encoded.pop();
    for (const frame of encoded) socket.write(frame);
    if (last) socket.end(last);
    else socket.end();
  }

  private send(session: Session, value: unknown, urgent = false): boolean {
    const { socket } = session;
    if (session.ended || socket.destroyed || socket.writableEnded) return false;
    let frame: Buffer;
    try {
      frame = encodeRemoteFrame(value);
    } catch {
      const id = (value as { id?: unknown }).id;
      if ((value as { type?: unknown }).type !== "result" || typeof id !== "string") return false;
      frame = encodeRemoteFrame({ type: "result", id, result: { ok: false, reason: "failed" } });
    }
    return this.write(session, frame, urgent);
  }

  /** Writes one encoded frame, or closes a peer that stopped reading. */
  private write(session: Session, frame: Buffer, urgent = false): boolean {
    const { socket } = session;
    if (session.ended || socket.destroyed || socket.writableEnded) return false;
    if (socket.writableLength + frame.length > MAX_QUEUED_WRITE_BYTES) {
      socket.destroy();
      return false;
    }
    if (urgent && "writeControl" in socket) socket.writeControl(frame);
    else socket.write(frame);
    return true;
  }
}

function grantSummary(grant: RemoteGrant): RemoteGrantSummary {
  return { grantEpoch: grant.epoch, repositories: grant.repositories, ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }) };
}

const isPrompt = (scope: RemoteEventScope) => scope.kind === "permission" || scope.kind === "question";
