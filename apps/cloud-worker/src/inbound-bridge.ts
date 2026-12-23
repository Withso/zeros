import { DESIGN_EDIT_FEATURE, DESIGN_APP_FEATURE, DESIGN_INTERACTION_FEATURE, DESIGN_BOARD_FEATURE, DESIGN_STRUCTURE_FEATURE, DESIGN_COMPACT_TOOLS_FEATURE, DESIGN_TOOLS_FEATURE, DESIGN_LAYOUT_FEATURE, DESIGN_LAYER_FEATURE, DESIGN_SHEET_FEATURE, DESIGN_CANVAS_FEATURE, DESIGN_BRIDGE_PATH, DESIGN_BRIDGE_PROTOCOL, DESIGN_LIMITS, DIRECT_DESIGN_FEATURE, DESIGN_PREVIEW_FEATURE } from "@zeros/protocol/cloud-design";
import { DesignSession, designEngineTooLarge, type DesignEngineHandler, type DesignHandler } from "./design";
import { DESIGN_ENGINE_FEATURE, DESIGN_ENGINE_LIMITS } from "@zeros/protocol/cloud-design-engine";
import { randomUUID } from "node:crypto";
import { CLOUD_WORKER_FEATURES } from "./worker-features";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer } from "ws";
import { CLOUD_V2_MAX_FRAME_BYTES, CLOUD_V2_WORKER_BRIDGE_PATH, CLOUD_V2_WORKER_BRIDGE_PROTOCOL, CLOUD_V2_WORKER_PORT,
  CloudV2ControlFrameSchema, type CloudV2ControlFrame, type CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import { DIRECT_GRANT_LIFE, SYNC_BRIDGE_PATH, SYNC_BRIDGE_PROTOCOL, SYNC_LIMITS, SYNC_REPOSITORY_CLOSE_CODE, SyncRenewFrameSchema } from "@zeros/protocol/workspace-sync";
import { TERMINAL_BRIDGE_PATH, TERMINAL_BRIDGE_PROTOCOL, TERMINAL_CLIENT_FRAME_TYPES, TERMINAL_LIMITS, TERMINAL_SERVER_FRAME_TYPES,
  TerminalRenewFrameSchema } from "@zeros/protocol/cloud-v2-terminal";
import { DIRECT_GITHUB_PR_OPERATION, DIRECT_READ_REFUSED_CODE, READ_BRIDGE_PATH, READ_BRIDGE_PROTOCOL, READ_LIMITS, READ_OPERATIONS, ReadRenewFrameSchema } from "@zeros/protocol/cloud-v2-reads";
import { readWorkerPublicKeys, WorkerTokenVerifier, type SyncRepositoryClaim } from "./worker-auth";
import { FileLinkOpenFrameSchema } from "@zeros/protocol/cloud-v2-file-links";
import { createMessage } from "@zeros/protocol/messages";
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION } from "@zeros/protocol/version";

interface Options {
  workspaceId: string; bootId: string; port?: number; publicKeys?: readonly string[]; publicKeysFile?: string;
  failedAuthLimit?: number; pingIntervalMs?: number; now?: () => number;
  onPushChange?: () => void;
  /** push-signals-v1: a `push` frame with runtimeUpdate: true. */
  onRuntimeUpdate?: () => void;
  /** Worker journal lines for sync sockets: short ids, codes and counts only. */
  log?(line: string): void;
  /** boot-timings-v1: each relay upgrade's outcome (101 accepted, or the worker's own refusal status). */
  onInbound?(status: 101 | 400 | 401 | 404 | 429 | 503): void;
  /** sync-context-v1 (team sharing 3A, activated workspaces): the sync socket's control-plane client handle. */
  design?: DesignHandler;
  /** direct-design-engine-v1: the desktop Design engine on this VM, once a workspace is configured. */
  designEngine?: DesignEngineHost;
  /** How long a Design socket waits for this VM's workspace configuration before it closes for a retry. */
  designConfigureWaitMs?: number;
  syncContexts?: SyncContexts;
  /** sync-repositories-v1: the worker's repositories as its latest configuration names them; unknown until configured. */
  syncLayout?(): SyncLayout | undefined;
}

export interface DesignEngineHost {
  handle: DesignEngineHandler;
  /** The configured workspace's organization; undefined until a workspace is configured. */
  organizationId(): string | undefined;
  /** The desktop engine capabilities this VM serves, advertised to the Design socket's Mac. */
  capabilities(): readonly string[];
  /** A Design socket closed: its catalog cursors and preview work end. */
  retire(connectionId: string): void;
}

/** sync-repositories-v1: which repository a sync grant may name. With several, exactly one of these; with one, none. */
export interface SyncLayout { several: boolean; repositories: readonly SyncRepositoryClaim[] }
const sameRepository = (a?: SyncRepositoryClaim, b?: SyncRepositoryClaim) =>
  a === b || !!a && !!b && a.position === b.position && a.repositoryId === b.repositoryId && a.folder === b.folder;
type ActivityReply = Extract<CloudV2ControlFrame, { t: "activity-reply" }>;
interface Connection {
  socket: WebSocket; clients: Map<string, string>; stops: Map<string, string>; alive: boolean;
  push?: { prompts: boolean };
  activity?: { id: string; finish: (reply: ActivityReply | null) => void };
}

/** The worker's execution contexts, as a sync socket's handle needs them. */
export interface SyncContexts {
  /** An activated workspace: a grant without its handle opens nothing. */
  required(): boolean;
  /** One successful renewal (after the clean boot) before any read: a grant may have been minted before a revocation. */
  admit(contextId: string, userId: string): Promise<boolean>;
  ended(contextId: string, listener: () => void): () => void;
  release(contextId: string): void;
  /** The handle's current state, checked before every read and reply: past its (possibly shortened) deadline it has ended. */
  live(contextId: string): boolean;
}
/** Order 3: one Mac's direct sync socket, carrying plain bridge messages for one passive client; or (direct-terminals-v1)
 * its direct terminal socket, carrying only `PTY_*` messages for one client; or (direct-reads-v1) its direct read
 * socket, carrying only read-list requests and their replies. */
interface SyncConnection { kind: DirectKind; socket: WebSocket; clientId: string; sub: string; dev: string; ctx?: string;
  /** sync-repositories-v1: the repository its grant names, the same on every renewal. */
  repository?: SyncRepositoryClaim; alive: boolean; deadline: number; renew?: ReturnType<typeof setTimeout>; queue: Promise<void>;
  /** A read socket's requests not yet answered: a deadline close with none is the ordinary end of an idle socket. */
  inFlight?: number }
type DirectKind = "sync" | "terminal" | "read" | "design";
const WRITE = { buffered: 4 * 1024 * 1024, sendMs: 10_000 };
/** A few full-size Design replies (thumbnail batches) may queue at a slow link's pace before the socket counts as stalled. */
const DESIGN_WRITE = { buffered: 4 * DESIGN_ENGINE_LIMITS.replyBytes, sendMs: 60_000 };
type DirectIdentity = { sub: string; dev: string; iat: number; ctx?: string; life?: number; repository?: SyncRepositoryClaim };
/** Sync backpressure: replies wait while more than this is buffered, for at most SYNC_STALL_MS. */
const SYNC_LOW_WATER_BYTES = 1024 * 1024, SYNC_STALL_MS = 120_000;
/** A sync socket lives until the newest accepted grant's SIGNED iat + 10 minutes, less the 30 s skew allowance. */
const syncDeadline = (iat: number) => (iat + SYNC_LIMITS.renewMs / 1000 - 30) * 1000;
/** A terminal socket is a write capability: it lives only TERMINAL_LIMITS.renewMs past its newest grant, less the same skew. */
const terminalDeadline = (iat: number) => (iat + TERMINAL_LIMITS.renewMs / 1000 - 30) * 1000;
/** Per repository: each repository of a workspace of several has its own sockets. */
const MAX_SYNC_SOCKETS = 4;
/** Under the Mac's 10 s Design dial budget, which also covers the grant and the upgrade. */
const DESIGN_CONFIGURE_WAIT_MS = 6_000, DESIGN_CONFIGURE_POLL_MS = 100;
const TERMINAL_IN: ReadonlySet<string> = new Set(TERMINAL_CLIENT_FRAME_TYPES), TERMINAL_OUT: ReadonlySet<string> = new Set(TERMINAL_SERVER_FRAME_TYPES);
/** A read socket sends requests (the worker refuses any outside the read list) and the bridge's own handshake frames ... */
const READ_IN: ReadonlySet<string> = new Set(["WORKSPACE_REQUEST", "CONNECTED", "HEARTBEAT"]);
/** ... and hears only replies and readiness: nothing broadcast (agent events, watches, terminal output). */
const READ_OUT: ReadonlySet<string> = new Set(["WORKSPACE_RESPONSE", "WORKSPACE_ERROR", "ENGINE_READY", "CONNECTION_REJECTED"]);
const READ_OPS: ReadonlySet<string> = new Set([...READ_OPERATIONS, DIRECT_GITHUB_PR_OPERATION]);
type ReadCensus = { opened: number; closed: Record<string, number>; answered: Record<string, number>; refused: Record<string, number> };
const emptyReadCensus = (): ReadCensus => ({ opened: 0, closed: {}, answered: {}, refused: {} });
const bump = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

/** Boat's protected route forwards to this loopback-only listener. Never log
 * request headers: Boat forwards its private _port_auth cookie too. */
export class InboundBridge {
  private readonly connections = new Set<Connection>();
  private readonly syncByContext = new Map<string, SyncConnection>();
  private readonly terminalByContext = new Map<string, SyncConnection>();
  private readonly terminals = new Map<string, SyncConnection>();
  private readonly designs = new Map<string, SyncConnection>();
  private readonly reads = new Map<string, SyncConnection>();
  /** direct-reads-v1, log only: read sockets opened and closed by code, requests answered and refused by operation. */
  private readCensus = emptyReadCensus();
  private readReport?: ReturnType<typeof setInterval>;
  private readonly routes = new Map<string, { connection: Connection; clientId: string }>();
  /** file-link-v1: each open link client's local id, the access epoch its grant named and when it ends; the newest epoch
   * seen this boot. */
  private readonly links = new Map<string, { epoch: bigint; deadline: number; timer: ReturnType<typeof setTimeout> }>();
  private linkEpoch = -1n;
  private readonly syncs = new Map<string, SyncConnection>();
  private readonly server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/v2/worker/health") { response.writeHead(404).end(); return; }
    const status = this.authenticate(request);
    response.writeHead(status || 200, { "Cache-Control": "no-store" }).end();
  });
  private readonly websockets = new WebSocketServer({ noServer: true, maxPayload: CLOUD_V2_MAX_FRAME_BYTES, perMessageDeflate: false,
    handleProtocols: (protocols, request) => request.url === SYNC_BRIDGE_PATH
      ? protocols.has(SYNC_BRIDGE_PROTOCOL) ? SYNC_BRIDGE_PROTOCOL : false
      : request.url === TERMINAL_BRIDGE_PATH ? protocols.has(TERMINAL_BRIDGE_PROTOCOL) ? TERMINAL_BRIDGE_PROTOCOL : false
      : request.url === DESIGN_BRIDGE_PATH ? protocols.has(DESIGN_BRIDGE_PROTOCOL) ? DESIGN_BRIDGE_PROTOCOL : false
      : request.url === READ_BRIDGE_PATH ? protocols.has(READ_BRIDGE_PROTOCOL) ? READ_BRIDGE_PROTOCOL : false
      : protocols.has(CLOUD_V2_WORKER_BRIDGE_PROTOCOL) ? CLOUD_V2_WORKER_BRIDGE_PROTOCOL : false });
  private verifier?: WorkerTokenVerifier;
  private receive?: (frame: CloudV2ControlFrame) => Promise<void>;
  private ping?: ReturnType<typeof setInterval>;
  private failures = 0;
  private failureWindow = 0;
  private readonly pushWaiters = new Set<() => void>();

  constructor(private readonly options: Options) {
    this.websockets.on("headers", headers => { headers.push(`X-Zeros-Worker-Features: ${CLOUD_WORKER_FEATURES}`); });
  }

  async start(receive: (frame: CloudV2ControlFrame) => Promise<void>): Promise<AddressInfo> {
    this.verifier = new WorkerTokenVerifier({ ...this.options, publicKeys: this.options.publicKeys ?? await readWorkerPublicKeys(this.options.publicKeysFile) });
    this.receive = receive;
    this.server.on("upgrade", (request, socket, head) => {
      if (request.method === "GET" && request.url === SYNC_BRIDGE_PATH) return this.upgradeDirect("sync", request, socket, head);
      if (request.method === "GET" && request.url === TERMINAL_BRIDGE_PATH) return this.upgradeDirect("terminal", request, socket, head);
      if (request.method === "GET" && request.url === DESIGN_BRIDGE_PATH && this.options.design) return this.upgradeDirect("design", request, socket, head);
      if (request.method === "GET" && request.url === READ_BRIDGE_PATH) return this.upgradeDirect("read", request, socket, head);
      const refuse = (status: 400 | 401 | 404 | 429 | 503) => { this.options.onInbound?.(status); this.reject(socket, status); };
      if (request.method !== "GET" || request.url !== CLOUD_V2_WORKER_BRIDGE_PATH) return refuse(404);
      const status = this.authenticate(request);
      if (status) return refuse(status as 401 | 429);
      const protocols = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map(value => value.trim());
      if (!protocols.includes(CLOUD_V2_WORKER_BRIDGE_PROTOCOL)) return refuse(400);
      if (this.connections.size >= 8) return refuse(503);
      // No frame parser exists for this socket until authentication succeeds.
      this.websockets.handleUpgrade(request, socket, head, ws => { this.options.onInbound?.(101); this.attach(ws); });
    });
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.options.port ?? CLOUD_V2_WORKER_PORT, "127.0.0.1", () => { this.server.off("error", reject); resolve(); });
    });
    this.ping = setInterval(() => {
      for (const connection of [...this.connections, ...this.syncs.values(), ...this.terminals.values(), ...this.reads.values(), ...this.designs.values()]) {
        if (!connection.alive) { connection.socket.terminate(); continue; }
        connection.alive = false; connection.socket.ping();
      }
    }, this.options.pingIntervalMs ?? 25_000);
    this.ping.unref();
    this.readReport = setInterval(() => {
      const census = this.takeReadCensus();
      if (census) this.options.log?.(`read census ${JSON.stringify(census)}`);
    }, 60_000);
    this.readReport.unref();
    return this.server.address() as AddressInfo;
  }

  /** The read census since the last call, or null when nothing happened. */
  takeReadCensus(): ReadCensus | null {
    const census = this.readCensus;
    if (!census.opened && ![census.closed, census.answered, census.refused].some(counts => Object.keys(counts).length)) return null;
    this.readCensus = emptyReadCensus();
    return census;
  }

  async send(frame: CloudV2WorkerFrame): Promise<boolean> {
    if (frame.t === "frame") {
      if (frame.clientId === "*") return (await Promise.all([...this.connections].map(({ socket }) => this.write(socket, frame)))).every(Boolean);
      const sync = this.syncs.get(frame.clientId);
      // A sync socket hears only its own replies and hints, as plain bridge messages, and nothing past its deadline.
      if (sync) {
        if (this.now() >= sync.deadline || (sync.ctx && !this.options.syncContexts?.live(sync.ctx))) { sync.socket.close(4001); return false; }
        return this.writeSync(sync, frame.frame as object);
      }
      const terminal = this.terminals.get(frame.clientId);
      // A terminal socket hears only terminal output for its own client, and nothing past its deadline or context.
      if (terminal) {
        if (this.now() >= terminal.deadline || (terminal.ctx && !this.options.syncContexts?.live(terminal.ctx))) { terminal.socket.close(4001); return false; }
        const type = (frame.frame as { type?: unknown }).type;
        return typeof type === "string" && TERMINAL_OUT.has(type) ? this.write(terminal.socket, frame.frame as object) : false;
      }
      const read = this.reads.get(frame.clientId);
      if (read) {
        if (this.now() >= read.deadline) { read.socket.close(4001); return false; }
        const out = frame.frame as { type?: unknown; op?: unknown; code?: unknown };
        if (typeof out.type !== "string" || !READ_OUT.has(out.type)) return false;
        if (out.type === "WORKSPACE_RESPONSE" || out.type === "WORKSPACE_ERROR") {
          read.inFlight = Math.max(0, (read.inFlight ?? 0) - 1);
          const op = typeof out.op === "string" && READ_OPS.has(out.op) ? out.op : "other";
          bump(out.code === DIRECT_READ_REFUSED_CODE ? this.readCensus.refused : this.readCensus.answered, op);
        }
        return this.write(read.socket, out);
      }
      if (this.linkExpired(frame.clientId)) return false;
      const route = this.routes.get(frame.clientId);
      return route ? this.write(route.connection.socket, { ...frame, clientId: route.clientId }) : false;
    }
    if (frame.t === "stop-ack") {
      for (const connection of this.connections) {
        const id = connection.stops.get(frame.id);
        if (id) {
          connection.stops.delete(frame.id);
          const sent = await this.write(connection.socket, { t: "stop-ack", id });
          // Move every replica onto its offline/wake path before Boat freezes
          // the VM. Another requester must receive its own pending ack first.
          if (sent) for (const peer of this.connections) if (!peer.stops.size) peer.socket.close(1001, "worker_stopping");
          // The workspace is stopping or archiving: a direct terminal ends with it, not at its grant deadline.
          if (sent) for (const direct of [...this.terminals.values(), ...this.reads.values(), ...this.designs.values()]) direct.socket.close(1001, "worker_stopping");
          return sent;
        }
      }
    }
    return false;
  }

  get promptPush(): boolean {
    return [...this.connections].some(connection => connection.push?.prompts && connection.socket.readyState === WebSocket.OPEN);
  }

  /** A prompt hint aborts the inbox's wait; losing push instead resumes HTTPS. */
  async waitForPromptFallback(signal?: AbortSignal): Promise<void> {
    if (!this.promptPush) return;
    await new Promise<void>((resolve, reject) => {
      const dispose = () => { this.pushWaiters.delete(check); signal?.removeEventListener("abort", abort); };
      const check = () => { if (!this.promptPush) { dispose(); resolve(); } };
      const abort = () => { dispose(); reject(new Error("Prompt wait cancelled.")); };
      this.pushWaiters.add(check);
      if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  async activity(idle: boolean, waiting?: { seq: number; chats: readonly string[] }): Promise<ActivityReply | null> {
    const connection = [...this.connections].find(peer => peer.push && peer.socket.readyState === WebSocket.OPEN);
    if (!connection || connection.activity) return null;
    const id = randomUUID();
    return new Promise(resolve => {
      const finish = (reply: ActivityReply | null) => {
        if (connection.activity?.id !== id) return;
        clearTimeout(timer); delete connection.activity; resolve(reply);
      };
      // Keep the slot until its ACK or close: a slow read must neither overlap
      // the next relay report nor detach the app. A late reply only frees it.
      const timer = setTimeout(() => resolve(null), 2_000);
      timer.unref();
      connection.activity = { id, finish };
      void this.write(connection.socket, { t: "activity", id, idle, ...(waiting ? { waiting: { seq: waiting.seq, chats: [...waiting.chats] } } : {}) }).then(sent => { if (!sent) finish(null); });
    });
  }

  private pushChanged(): void {
    for (const wake of [...this.pushWaiters]) wake();
    this.options.onPushChange?.();
  }

  async dispose(): Promise<void> {
    clearInterval(this.ping); clearInterval(this.readReport);
    for (const id of [...this.links.keys()]) this.forgetLink(id);
    for (const connection of this.connections) connection.socket.terminate();
    for (const sync of [...this.syncs.values(), ...this.terminals.values(), ...this.reads.values(), ...this.designs.values()]) { clearTimeout(sync.renew); sync.socket.terminate(); }
    await new Promise<void>(resolve => this.websockets.close(() => resolve()));
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  /** A Mac's sync grant, and only that, opens the sync path; its terminal grant, and only that, opens the terminal path.
   * A control grant opens neither. */
  private upgradeDirect(kind: DirectKind, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const accepted = this.accept(kind, request.headers["x-zeros-worker-auth"]);
    const identity = accepted && accepted.ctx === undefined && this.options.syncContexts?.required() ? null : accepted;
    if (!identity) {
      if (Date.now() - this.failureWindow >= 30_000) { this.failureWindow = Date.now(); this.failures = 0; }
      this.failures++;
      return this.reject(socket, this.failures > (this.options.failedAuthLimit ?? 32) ? 429 : 401);
    }
    const protocols = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map(value => value.trim());
    if (!protocols.includes(kind === "sync" ? SYNC_BRIDGE_PROTOCOL : kind === "terminal" ? TERMINAL_BRIDGE_PROTOCOL : kind === "design" ? DESIGN_BRIDGE_PROTOCOL : READ_BRIDGE_PROTOCOL)) return this.reject(socket, 400);
    if (kind === "sync" ? [...this.syncs.values()].filter(other => other.repository?.position === identity.repository?.position).length >= MAX_SYNC_SOCKETS
      : kind === "terminal" ? this.terminals.size >= TERMINAL_LIMITS.sockets
      : kind === "design" ? this.designs.size >= READ_LIMITS.sockets : this.reads.size >= READ_LIMITS.sockets) return this.reject(socket, 503);
    // A repository that is not the worker's opens nothing; its close code tells the client to stop that subfolder.
    const refused = kind === "sync" && this.repositoryRefused(identity.repository);
    this.websockets.handleUpgrade(request, socket, head, ws => {
      if (refused) { ws.on("error", () => {}); this.options.log?.("sync socket refused repository"); ws.close(SYNC_REPOSITORY_CLOSE_CODE, "sync_repository_changed"); return; }
      this.attachSync(ws, identity, kind);
    });
  }

  /** sync-repositories-v1: whether a sync grant's repository is not the worker's now. Before the first configuration
   * the worker checks it again when it serves a request, and this bridge when the layout arrives. */
  private repositoryRefused(repository?: SyncRepositoryClaim): boolean {
    const layout = this.options.syncLayout?.();
    if (!layout) return false;
    if (!layout.several) return repository !== undefined;
    // Never the first repository for a grant that names none.
    return !repository || !layout.repositories.some(entry => sameRepository(entry, repository));
  }

  /** The worker's repositories changed: a socket whose repository is no longer one of them closes, and only it. */
  syncLayoutChanged(): void {
    for (const sync of this.syncs.values()) if (this.repositoryRefused(sync.repository)) {
      this.options.log?.(`sync socket repository changed client=${sync.clientId.slice(0, 8)}`);
      sync.socket.close(SYNC_REPOSITORY_CLOSE_CODE, "sync_repository_changed");
    }
  }

  private accept(kind: DirectKind, token: unknown): DirectIdentity | null | undefined {
    return kind === "sync" ? this.verifier?.acceptSync(token) : kind === "terminal" ? this.verifier?.acceptTerminal(token) : kind === "design" ? this.verifier?.acceptDesign(token) : this.verifier?.acceptRead(token);
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** The configured workspace's organization. A Design socket can open while this VM still configures after a boot or wake. */
  private async designOrganization(engine: DesignEngineHost, socket: WebSocket): Promise<string | undefined> {
    const until = Date.now() + (this.options.designConfigureWaitMs ?? DESIGN_CONFIGURE_WAIT_MS);
    for (;;) {
      const organizationId = engine.organizationId();
      if (organizationId || socket.readyState !== WebSocket.OPEN || Date.now() >= until) return organizationId;
      await new Promise(resolve => setTimeout(resolve, DESIGN_CONFIGURE_POLL_MS));
    }
  }

  /** A read socket lives READ_LIMITS.renewMs past its newest grant's signing, or past its acceptance if this clock is
   * earlier, so a grant signed ahead of this clock cannot stretch it. A terminal or read grant with a `life` claim
   * (direct-grant-life-v1, at most DIRECT_GRANT_LIFE.lifeSeconds) lives that long from the same instant, less the skew. */
  private deadline(kind: DirectKind, iat: number, life?: number): number {
    if (life !== undefined && kind !== "sync") return Math.min(iat * 1000, this.now()) + (life - DIRECT_GRANT_LIFE.skewSeconds) * 1000;
    return kind === "sync" ? syncDeadline(iat) : kind === "terminal" ? terminalDeadline(iat) : Math.min(iat * 1000, this.now()) + READ_LIMITS.renewMs;
  }

  private attachSync(socket: WebSocket, identity: DirectIdentity, kind: DirectKind = "sync"): void {
    const sockets = kind === "sync" ? this.syncs : kind === "terminal" ? this.terminals : kind === "design" ? this.designs : this.reads;
    // A read grant never carries a handle (acceptRead), so only sync and terminal sockets are kept by context.
    const byContext = kind === "sync" ? this.syncByContext : this.terminalByContext;
    const sync: SyncConnection = { kind, socket, clientId: randomUUID(), sub: identity.sub, dev: identity.dev, ...(identity.ctx ? { ctx: identity.ctx } : {}),
      ...(kind === "sync" && identity.repository ? { repository: identity.repository } : {}),
      alive: true, deadline: this.deadline(kind, identity.iat, identity.life), queue: Promise.resolve() };
    const contexts = identity.ctx ? this.options.syncContexts : undefined;
    // One live socket per handle: a new one replaces its predecessor (which then releases nothing).
    if (sync.ctx) {
      const previous = byContext.get(sync.ctx);
      byContext.set(sync.ctx, sync);
      previous?.socket.close(1000);
    }
    let stopEnded = () => {};
    // Nothing is read, and the passive client is not opened, until the handle's first renewal succeeds.
    const admitted: Promise<boolean> = sync.ctx && contexts ? contexts.admit(sync.ctx, sync.sub).catch(() => false) : Promise.resolve(true);
    const engine = kind === "design" ? this.options.designEngine : undefined;
    // Both are set before the socket is ready, so before any frame is handled.
    let organizationId: string | undefined;
    let design: DesignSession | undefined;
    const designSession = () => new DesignSession(
      this.options.workspaceId, this.options.design!,
      () => socket.readyState === WebSocket.OPEN && this.now() < sync.deadline && !this.options.syncContexts?.required(),
      // A Design reply can carry a thumbnail batch: it may queue behind another instead of ending the socket.
      reply => this.write(socket, reply, organizationId ? DESIGN_WRITE : undefined,
        reply.type === "DESIGN_ENGINE_RESPONSE" ? designEngineTooLarge(reply.requestId) : undefined), () => socket.close(4003),
      organizationId ? engine!.handle : undefined, organizationId,
      // The grant's person and Mac: a catalog cursor never outlives, or crosses to, another holder.
      { id: sync.clientId, authority: JSON.stringify([sync.sub, sync.dev]) },
    );
    let opened = false;
    // Unrenewed past its deadline: closed, so a revoked Mac stops reading without any push.
    const arm = () => { clearTimeout(sync.renew); sync.renew = setTimeout(() => socket.close(4001), Math.max(0, sync.deadline - this.now())); sync.renew.unref?.(); };
    arm();
    sockets.set(sync.clientId, sync);
    socket.on("error", () => {});
    socket.on("pong", () => { sync.alive = true; });
    // Read sockets open and close with every reading spell: counted in the census, not logged one by one.
    if (kind === "read") this.readCensus.opened++;
    else this.options.log?.(`${kind} socket open client=${sync.clientId.slice(0, 8)}`);
    // The Mac's device id: a sync's keep-awake allowance counts per device across sockets.
    const ready = admitted.then(async ok => {
      if (!ok) { socket.close(4001); return false; }
      if (engine && this.options.design) {
        organizationId = await this.designOrganization(engine, socket);
        // Retryable: an ENGINE_READY without the engine would tell the Mac this VM has none.
        if (!organizationId) { if (socket.readyState === socket.OPEN) socket.close(1013); return false; }
      }
      if (socket.readyState !== socket.OPEN) return false;
      // The handle exists once admitted: from now on its end (revoked, refused, expired) closes this socket.
      if (sync.ctx && contexts) stopEnded = contexts.ended(sync.ctx, () => socket.close(4001));
      // Design never opens a general workspace client or enters the relay dispatch table.
      if (kind === "design") {
        if (this.options.design) design = designSession();
        void this.write(socket, { type: "ENGINE_READY", instanceId: this.options.bootId, capabilities: [DIRECT_DESIGN_FEATURE, DESIGN_PREVIEW_FEATURE, DESIGN_CANVAS_FEATURE, DESIGN_SHEET_FEATURE, DESIGN_LAYER_FEATURE, DESIGN_LAYOUT_FEATURE, DESIGN_TOOLS_FEATURE, DESIGN_COMPACT_TOOLS_FEATURE, DESIGN_STRUCTURE_FEATURE, DESIGN_BOARD_FEATURE, DESIGN_INTERACTION_FEATURE, DESIGN_APP_FEATURE, DESIGN_EDIT_FEATURE,
          ...(organizationId ? [DESIGN_ENGINE_FEATURE, ...engine!.capabilities()] : [])] });
        return true;
      }
      opened = true;
      // A terminal client is the grant's person and context (control-plane signed), so its shells are theirs.
      void this.receive!(kind === "sync" ? { t: "open", clientId: sync.clientId, passive: true, device: sync.dev, ...(sync.repository ? { repository: sync.repository } : {}) }
        : kind === "read" ? { t: "open", clientId: sync.clientId, reader: true }
        : { t: "open", clientId: sync.clientId, terminal: true, ...(sync.ctx ? { userId: sync.sub, contextId: sync.ctx } : {}) }).catch(() => socket.close(1011));
      return true;
    });
    socket.on("message", (data, binary) => { void ready.then(ok => { if (ok) handle(data, binary); }); });
    const handle = (data: WebSocket.RawData, binary: boolean) => {
      if (binary || (design && Buffer.isBuffer(data) && data.length > (organizationId ? DESIGN_ENGINE_LIMITS.requestBytes : DESIGN_LIMITS.bytes))) { socket.close(4003); return; }
      // Checked on every frame, a renewal included: a late renewal cannot revive a socket.
      if (this.now() >= sync.deadline || (sync.ctx && contexts && !contexts.live(sync.ctx))) { socket.close(4001); return; }
      let value: unknown;
      try { value = JSON.parse(data.toString()); } catch { socket.close(4003); return; }
      if (value && typeof value === "object" && (value as { t?: unknown }).t === "renew") {
        const renew = (kind === "sync" ? SyncRenewFrameSchema : kind === "terminal" ? TerminalRenewFrameSchema : ReadRenewFrameSchema).safeParse(value);
        const next = renew.success ? this.accept(kind, renew.data.grant) : null;
        if (!next || next.sub !== sync.sub || next.dev !== sync.dev || next.ctx !== sync.ctx) { socket.close(4001); return; }
        // sync-repositories-v1: a renewal names the same repository, and it is still the worker's.
        if (kind === "sync" && (!sameRepository(next.repository, sync.repository) || this.repositoryRefused(next.repository))) {
          socket.close(SYNC_REPOSITORY_CLOSE_CODE, "sync_repository_changed"); return;
        }
        // A held grant (older iat) cannot extend the deadline; only a newer signature moves it.
        sync.deadline = Math.max(sync.deadline, this.deadline(kind, next.iat, next.life));
        arm(); return;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) { socket.close(4003); return; }
      if (design) return design.receive(value);
      if (kind === "terminal" && !TERMINAL_IN.has(String((value as { type?: unknown }).type))) { socket.close(4003); return; }
      if (kind === "read") {
        const type = String((value as { type?: unknown }).type);
        if (!READ_IN.has(type)) { socket.close(4003); return; }
        if (type === "WORKSPACE_REQUEST") sync.inFlight = (sync.inFlight ?? 0) + 1;
      }
      void this.receive!({ t: "frame", clientId: sync.clientId, frame: value as Record<string, unknown> } as CloudV2ControlFrame).catch(() => socket.close(1011));
    };
    socket.on("close", code => {
      clearTimeout(sync.renew);
      design?.dispose();
      if (design && organizationId) engine!.retire(sync.clientId);
      stopEnded();
      if (sync.ctx && byContext.get(sync.ctx) === sync) { byContext.delete(sync.ctx); contexts?.release(sync.ctx); }
      if (kind === "read") {
        bump(this.readCensus.closed, String(code));
        // An idle socket closing at its deadline is the contract working; only one that leaves requests unanswered is worth a line.
        if (sync.inFlight) this.options.log?.(`read socket closed client=${sync.clientId.slice(0, 8)} code=${code} in_flight=${sync.inFlight}`);
      } else this.options.log?.(`${kind} socket closed client=${sync.clientId.slice(0, 8)} code=${code}`);
      if (sockets.get(sync.clientId) !== sync) return;
      sockets.delete(sync.clientId);
      if (opened) void this.receive!({ t: "close", clientId: sync.clientId }).catch(() => {});
    });
  }

  private authenticate(request: IncomingMessage): number {
    // Failed attempts must never lock out an authentic control-plane grant.
    if (this.verifier?.accept(request.headers["x-zeros-worker-auth"])) return 0;
    if (Date.now() - this.failureWindow >= 30_000) { this.failureWindow = Date.now(); this.failures = 0; }
    if (this.failures >= (this.options.failedAuthLimit ?? 32)) return 429;
    this.failures++; return 401;
  }

  private reject(socket: Duplex, status: number): void {
    socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  }

  private attach(socket: WebSocket): void {
    const connection: Connection = { socket, clients: new Map(), stops: new Map(), alive: true };
    this.connections.add(connection);
    socket.on("error", () => {});
    socket.on("pong", () => { connection.alive = true; });
    socket.on("message", (data, binary) => {
      if (binary) { socket.close(4003); return; }
      let frame: CloudV2ControlFrame, raw: unknown;
      try { raw = JSON.parse(data.toString()); } catch { socket.close(4003); return; }
      if (raw && typeof raw === "object" && (raw as { t?: unknown }).t === "link-open") { this.openLink(connection, raw); return; }
      try { frame = CloudV2ControlFrameSchema.parse(raw); }
      catch { socket.close(4003); return; }
      if (frame.t === "push") {
        const changed = !connection.push || connection.push.prompts !== frame.prompts;
        connection.push = { prompts: frame.prompts };
        if (changed) this.pushChanged();
        if (frame.runtimeUpdate) this.options.onRuntimeUpdate?.();
        return;
      } else if (frame.t === "activity-reply") {
        if (connection.activity?.id === frame.id) connection.activity.finish(frame);
        return;
      } else if (frame.t === "open") {
        // A link client opens only through `link-open` and its grant.
        if (frame.link || connection.clients.has(frame.clientId) || connection.clients.size >= 256) { socket.close(4003); return; }
        const id = randomUUID();
        connection.clients.set(frame.clientId, id); this.routes.set(id, { connection, clientId: frame.clientId });
        // Routing uses the local id; terminal and client leases name the control plane's own (any sent value is replaced).
        frame = { ...frame, clientId: id, authorityClientId: frame.clientId };
      } else if (frame.t === "frame" || frame.t === "close") {
        const id = connection.clients.get(frame.clientId);
        if (!id) { socket.close(4003); return; }
        if (frame.t === "frame" && this.linkExpired(id)) return;
        if (frame.t === "close") { connection.clients.delete(frame.clientId); this.routes.delete(id); this.forgetLink(id); }
        frame = { ...frame, clientId: id };
      } else if (frame.t === "stop") {
        if (connection.stops.size >= 8) { socket.close(4003); return; }
        const id = randomUUID(); connection.stops.set(id, frame.id); frame = { ...frame, id };
      // A per-context revocation (3A) ends one person's context; the carrier and everyone else on it stay up.
      } else if (frame.t !== "config" && frame.t !== "prompts" && frame.t !== "revoke-context") { socket.close(4003); return; }
      void this.receive!(frame).catch(() => socket.close(1011));
    });
    socket.on("close", () => {
      this.connections.delete(connection);
      connection.activity?.finish(null);
      if (connection.push) this.pushChanged();
      for (const clientId of connection.clients.values()) {
        this.routes.delete(clientId); this.forgetLink(clientId);
        void this.receive!({ t: "close", clientId }).catch(() => {});
      }
      connection.clients.clear(); connection.stops.clear();
    });
  }

  /** file-link-v1: a link client on a control connection, opened only by a single-use grant the control plane signed for
   * exactly these paths. The worker holds no access epoch of its own: a grant naming a newer one than any seen this boot
   * ends every link client opened under an older one, and a grant naming an older one is refused. A refusal answers
   * CONNECTION_REJECTED on that client and leaves the connection open. */
  private openLink(connection: Connection, raw: unknown): void {
    const parsed = FileLinkOpenFrameSchema.safeParse(raw);
    if (!parsed.success || connection.clients.has(parsed.data.clientId) || connection.clients.size >= 256) { connection.socket.close(4003); return; }
    const { t: _, clientId, grant, ...names } = parsed.data, accepted = this.verifier!.acceptLink(grant, names);
    if (!accepted || accepted.epoch < this.linkEpoch) { void this.write(connection.socket, { t: "frame", clientId, frame: linkRejected() }); return; }
    if (accepted.epoch > this.linkEpoch) {
      this.linkEpoch = accepted.epoch;
      for (const [id, link] of [...this.links]) if (link.epoch < accepted.epoch) this.endLink(id);
    }
    const id = randomUUID(), timer = setTimeout(() => this.endLink(id), LINK_CLIENT_LIFE_MS);
    timer.unref?.();
    connection.clients.set(clientId, id); this.routes.set(id, { connection, clientId });
    this.links.set(id, { epoch: accepted.epoch, deadline: this.now() + LINK_CLIENT_LIFE_MS, timer });
    void this.receive!({ t: "open", clientId: id, authorityClientId: clientId, link: { id: accepted.linkId, role: accepted.role, userId: accepted.userId,
      epoch: accepted.epoch.toString(), ...names, ...(accepted.repository ? { repository: accepted.repository } : {}) } }).catch(() => connection.socket.close(1011));
  }

  /** A link client past its life is ended now, whatever the control plane does: it answers nothing more. */
  private linkExpired(id: string): boolean {
    const link = this.links.get(id);
    if (!link || this.now() < link.deadline) return false;
    this.endLink(id);
    return true;
  }

  private forgetLink(id: string): void {
    clearTimeout(this.links.get(id)?.timer);
    this.links.delete(id);
  }

  private endLink(id: string): void {
    const route = this.routes.get(id);
    this.forgetLink(id); this.routes.delete(id);
    if (!route) return;
    route.connection.clients.delete(route.clientId);
    void this.write(route.connection.socket, { t: "frame", clientId: route.clientId, frame: linkRejected() });
    void this.receive!({ t: "close", clientId: id }).catch(() => {});
  }

  /** A sync socket carries large replies (bundle chunks, batches) over a Mac's own link: they queue in
   * order and wait for the send buffer to drain (backpressure) instead of ending the socket. A link
   * that does not drain for SYNC_STALL_MS is closed with 4008; the Mac reconnects and backs off. */
  private writeSync(sync: SyncConnection, frame: object): Promise<boolean> {
    const run = sync.queue.then(() => this.writePaced(sync, frame));
    sync.queue = run.then(() => {}, () => {});
    return run;
  }
  private async writePaced(sync: SyncConnection, frame: object): Promise<boolean> {
    const socket = sync.socket;
    if (socket.readyState !== WebSocket.OPEN) return false;
    const payload = JSON.stringify(frame), bytes = Buffer.byteLength(payload);
    if (bytes > CLOUD_V2_MAX_FRAME_BYTES) { socket.close(1009); return false; }
    const started = Date.now();
    while (socket.bufferedAmount > SYNC_LOW_WATER_BYTES) {
      if (Date.now() - started > SYNC_STALL_MS) { this.options.log?.(`sync socket stalled client=${sync.clientId.slice(0, 8)}`); socket.close(4008); return false; }
      await new Promise(resolve => setTimeout(resolve, 25));
      if (socket.readyState !== WebSocket.OPEN) return false;
    }
    return new Promise(resolve => {
      // Long enough for a slow link (at least 32 KiB/s), never the 10 s a small control frame gets.
      const timer = setTimeout(() => { socket.close(4008); resolve(false); }, Math.max(30_000, Math.ceil(bytes / 32_768) * 1000));
      socket.send(payload, error => { clearTimeout(timer); resolve(!error); });
    });
  }

  /** `oversized` replaces a frame past the frame limit, which otherwise ends the socket. */
  private async write(socket: WebSocket, frame: CloudV2WorkerFrame | object, limits: { buffered: number; sendMs: number } = WRITE, oversized?: object): Promise<boolean> {
    if (socket.readyState !== WebSocket.OPEN) return false;
    let payload = JSON.stringify(frame), bytes = Buffer.byteLength(payload);
    if (oversized && bytes > CLOUD_V2_MAX_FRAME_BYTES) { payload = JSON.stringify(oversized); bytes = Buffer.byteLength(payload); }
    if (bytes > CLOUD_V2_MAX_FRAME_BYTES || socket.bufferedAmount > limits.buffered) { socket.terminate(); return false; }
    return new Promise(resolve => {
      const timer = setTimeout(() => { socket.terminate(); resolve(false); }, limits.sendMs);
      socket.send(payload, error => { clearTimeout(timer); resolve(!error); });
    });
  }
}

/** A link client's life: a control-plane pass ends within its 300 s lease, so no client of a stuck pass outlives it. */
export const LINK_CLIENT_LIFE_MS = 300_000;
const linkRejected = () => createMessage({ type: "CONNECTION_REJECTED", source: "engine", reason: "auth-invalid",
  message: "This file link grant is not valid here.", engineProtocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_SUPPORTED_PROTOCOL });
