import { withoutNewerCodeSetup } from "./workspace-repositories.js";
import { workerSupportsRepositoryNames, workerSupportsSetupNewerCode, workerSupportsDevFixtureGit, workerSupportsHistoryCadence, workerSupportsHistoryGzip, workerSupportsReviewEffort } from "./worker-connection.js";
// The app keeps its ordinary bridge and one-use connect ticket. Each control-
// plane replica dials the worker's private Boat route; no worker rendezvous or
// cross-replica app affinity is needed. Only app sockets are retained here.
import type { CloudStartRecords } from "./start-records.js";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { randomUUID } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { CLOUD_V2_CLIENT_OPERATIONS, CLOUD_V2_MAX_FRAME_BYTES, CloudV2WorkerFrameSchema, workerBehavior, type CloudV2ControlFrame, type CloudV2ContextReason } from "./contract.js";
import type { PostgresSecurityEventBroker } from "../security-events.js";
import { type AppAccess, type AppAccessRead, appAccessKey, appAccessMismatch } from "./app-access-cache.js";
import type { WorkerSessionCacheEntry } from "./worker-session-cache.js";
import type { CloudV2Store, CloudV2Workspace, CloudV2WorkerBinding, CloudV2AppGrant } from "./store.js";
import { requireWorkspaceCreator } from "./workspace-access.js";
import { isCloudV2Token } from "./tokens.js";
import type { CloudExecutionContexts } from "./execution/store.js";
import { ExecutionContextRevoked } from "./execution/errors.js";
import { cloudClientReadFrame } from "./execution/clients.js";
import { driveConfig } from "./drive-config.js";
import { workerSupportsDrive, dialWorker, WorkerConnectionFailure, workerSupportsActingUser, workerSupportsCreatorLogins, workerSupportsCreatorModels, workerSupportsCreatorCommitIdentity, workerSupportsApi, workerSupportsLocalCommands, workerSupportsLocalCommandReason, workerSupportsDeviceCommands, workerSupportsWorkspaceCommands, workerSupportsAgentHandovers, workerSupportsNotifyUser, workerSupportsCheckout, workerSupportsCheckoutSource, workerSupportsMcp, workerSupportsMcpKeepRunning, workerSupportsMcpOffHere, workerSupportsMcpToolPermissions, workerSupportsMcpToolAccount, workerSupportsSetup, workerSupportsRepositoryBehavior, workerSupportsRepositoryRunActions, workerSupportsRepositorySetup, workerSupportsGithub, workerSupportsGitIdentity, workerSupportsGithubUserTokens, workerSupportsAgentInteractions, workerSupportsCodeReview, workerSupportsHistoryReplacement, workerSupportsHistoryDigests, workerSupportsHistoryBatch, workerSupportsMcpFormFields, workerSupportsContextCompact, workerSupportsSetupRerun, workerSupportsCutRevision, workerSupportsMergePreview, workerSupportsInteractionResults, workerSupportsFileSizes, workerSupportsAttachmentResume, workerSupportsTurnEvents, workerSupportsLiveWaiting, workerSupportsQuietReports, workerSupportsBootTimings, workerSupportsCheckoutFailureCause, workerSupportsCheckoutUpstream, workerSupportsDirectGithub, workerSupportsEnvironment, workerSupportsEnvironmentReload, workerSupportsRuntimeUpdate, workerSupportsPushSignals, workerSupportsPush, type WorkerRoute, workerSupportsMcpMemberToolRules } from "./worker-connection.js";
import { addressForgotten } from "./worker-reroute.js";
import { LIVE_CONNECTION_UNAVAILABLE, type CloudLiveRecovery } from "./live-recovery.js";
import { WorkerDialBackoff } from "./worker-dial-backoff.js";
import { workerGitIdentity } from "./worker-git-identity.js";
import { emitCloudV2Timing, type CloudV2TimingRecord } from "./lifecycle.js";
import { HotPathMetrics } from "./hot-path-metrics.js";
import { HttpError } from "../authz.js";
import type { CloudSourceContinuation, CloudSourceProof } from "./source-authority.js";
import { CLOUD_CLIENT_ROLLOVER_PROTOCOL, CloudConnectionRenewSchema, clientAuthenticationSchedule } from "./client-auth-contract.js";
import { CLOUD_PROMPT_RECEIPTS_PROTOCOL, type CloudPromptReceiptFrame, type CloudPromptReceiptStreamFrame } from "./prompt-contract.js";
import type { PromptReceiptSink } from "./prompt-receipts.js";
import type { DeployDrain } from "./deploy-drain.js";
import { workerRuntimeMcpServers } from "../mcp/model.js";

const ADMISSION_RETRY_MIN_MS = 250, ADMISSION_RETRY_MAX_MS = 2_000;
const OUTPUT_AUTHORITY_ATTEMPTS = 3;
/** Older connections have no execution proof carrying their authority expiry. */
const LEGACY_AUTHORITY_WINDOW_MS = 5_000;
export const CLOUD_V2_BRIDGE_PROTOCOL = "zeros.cloud.v2";
export const CLOUD_V2_EXPLICIT_WAKE_PROTOCOL = "zeros.cloud.v2.explicit-wake";
/** Both explicit-wake subprotocols keep explicit-wake semantics; only the receipt one carries receipt frames. */
const explicitWake = (ws: WebSocket) => ws.protocol === CLOUD_V2_EXPLICIT_WAKE_PROTOCOL || ws.protocol === CLOUD_PROMPT_RECEIPTS_PROTOCOL;
const BRIDGE_PATH = /^\/v2\/cloud\/workspaces\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/bridge$/;
const CONFIG_REFRESH_MS = 12 * 60 * 60_000;
const MAX_QUEUED_FRAMES = 64;
const MAX_QUEUED_OUTPUT_FRAMES = 1024;
const MAX_QUEUED_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_COALESCED_WRITE_BYTES = 64 * 1024;
const MAX_QUEUED_RECEIPT_FRAMES = 1024;
const RECEIPT_FRAME_TYPES = new Set(["CLOUD_PROMPT_RECEIPT", "CLOUD_PROMPT_RECEIPTS"]);
const PERSON_ACTIVITY_MARK_INTERVAL_MS = 60_000;
const INVALID_FRAME = Symbol("invalid_frame");
type ConfigFrame = Extract<CloudV2ControlFrame, { t: "config" }>;
type ActivityReply = Omit<Extract<CloudV2ControlFrame, { t: "activity-reply" }>, "t" | "id">;

const CONNECT_WINDOW_MS = 60_000;
/** Network outcomes of a dial; a cancelled or malformed route says nothing about the worker. */
const BACKOFF_REASONS = new Set<WorkerConnectionFailure["reason"]>(["gateway", "server_unavailable", "refused", "transport", "timeout"]);
/** Gateway refusals in one connect before its route is asked for again. */
const REROUTE_AFTER_GATEWAY_FAILURES = 3;
/** A connect that keeps a route between dials reads it again after a failed dial once this has passed since its last
 * read, so a workspace that began stopping, or a boot that was replaced, is not dialed for the rest of the window. The
 * interval doubles with each such read, up to `ROUTE_REFRESH_MAX_MS`: a worker failing fast for a whole window costs a
 * handful of reads (2, 6, 14, 30, 46 s), not one every 2 s. */
const ROUTE_REFRESH_MS = 2_000, ROUTE_REFRESH_MAX_MS = 16_000;
/** A stopping workspace's Stop ends early only once its route has failed it, by gateway refusals or a timeout, for this
 * long since the first such dial began. A worker restarting inside its VM answers 502 for several seconds (systemd
 * restarts it in about 5 s), and its Stop is what flushes the native turn's final rows before the machine stops.
 * This is when a failure may first spend the route, not when the Stop ends: the first failure at or past it spends the
 * route, and the Stop ends at the next attempt. At the production retry delays (250 ms doubling to 2 s), a route that
 * fails fast throughout ends its Stop about 14 s after the first failed dial (dials at 0 ... 9.75 and 11.75 s, then 2 s
 * more); a single slow failure that alone reaches it ends the Stop at the next attempt. */
const STOP_UNREACHABLE_MS = 10_000;
/** A route whose worker refused this window's grant is not dialed again for this long: the route is read again at once,
 * then at this interval or when a worker says hello, so a replaced boot's worker never reaches its failed-attempt limit. */
const REFUSED_BOOT_REREAD_MS = 5_000;
/** The worker's answers to a grant it does not accept: one for another boot, then its failed-attempt limit. */
const GRANT_REFUSED = new Set([401, 403, 429]);

export type CloudV2RelayDeps = {
  starts?: Pick<CloudStartRecords, "waiting"> & Partial<Pick<CloudStartRecords, "firstFile">>;
  execution?: CloudExecutionContexts;
  store: Pick<CloudV2Store, "consumeConnectTicket" | "get" | "accessEpoch" | "appAccessSnapshot" | "loginRevision"> &
    Partial<Pick<CloudV2Store, "markMachinePersonActivity">>;
  securityEvents?: Pick<PostgresSecurityEventBroker, "start" | "subscribe">;
  /** CLOUD_V2_APP_ACCESS_CACHE (app-access-cache.ts): a creator room's verdict outlives its window while its entry holds. */
  appAccess?: AppAccess;
  /** proof, when present, comes from this room's current allowed database read. */
  config(workspace: CloudV2Workspace, mode?: "admission" | "continuation", proof?: CloudSourceProof): Promise<ConfigFrame>;
  apiConfiguration?(workspaceId: string): Promise<ConfigFrame["api"]>;
  localCommandsEnabled?(workspaceId: string): Promise<boolean>;
  /** What else this workspace's agents may name: `devices` for a device-commands-v1 worker, `workspaces` for a workspace-commands-v1 one. */
  commandOffers?(workspaceId: string): Promise<{ devices: boolean; workspaces: boolean }>;
  /** Whether a workspace without acting users offers its owner's computers to its agents. */
  handoversOffered?(workspaceId: string): Promise<boolean>;
  /** history-batch-v1 is served (the worker routes' history/batch is mounted on this control plane). */
  historyBatch?: boolean;
  /** turn-events-v1: offered beside historyBatch when the HTTP routes can apply the events (prompt outbox present). */
  turnEvents?: boolean;
  /** live-waiting-v1: offered to workers that advertise it when the live flag and prompt outbox are on. */
  liveWaiting?: boolean;
  checkoutUpstream?: boolean;
  /** CLOUD_V2_DIRECT_GITHUB_ENABLED: config.directGithub for a creator-only workspace's worker that advertises direct-github-v1. */
  directGithub?: boolean;
  /** DRIVE_SIGNING_KEY is set: config.drive for workers that advertise drive-v1. */
  driveEnabled?: boolean;
  /** CLOUD_V2_HISTORY_CADENCE=conductor: config.historyCadence "turn-30s" for workers that advertise history-cadence-v1. */
  historyCadence?: boolean;
  /** CLOUD_V2_HISTORY_GZIP_ENABLED: config.historyGzip for batching workers that advertise history-gzip-v1. */
  historyGzip?: boolean;
  /** prompt-receipts-v1 is served: this process LISTENs for receipt notices (cloud/prompt-receipts.ts). */
  promptReceipts?: boolean;
  retireLocalSender?(workspaceId: string, userId: string, accessEpoch: string, sessionId: string | null): Promise<void>;
  runtimeAdmission?: {
    admitClient(workspaceId: string, clientId: string): Promise<boolean>;
    renewClient(workspaceId: string, clientId: string): Promise<boolean>;
    releaseClient(workspaceId: string, clientId: string): Promise<void>;
  };
  authorizeSource?(workspace: CloudV2Workspace): Promise<void>;
  continueSource?(workspace: CloudV2Workspace, proof?: CloudSourceProof): Promise<CloudSourceContinuation>;
  workerRoute(workspaceId: string): Promise<WorkerRoute | null>;
  waitReady?(workspace: CloudV2Workspace, signal: AbortSignal, timeoutMs: number): Promise<void>;
  liveRecovery?: Pick<CloudLiveRecovery, "failed" | "connected" | "exhausted">;
  /** Asks for a running workspace's route again and keeps what comes back; resolves whether the route is now current.
   * A route that answers the gateway's errors can need only that (one asked for while its machine was starting). */
  reroute?(route: WorkerRoute): Promise<boolean>;
  /** CLOUD_V2_FAST_WAKE_ENABLED: a wake kept the stored route without asking, so a refused or hanging dial asks again too. */
  rerouteStored?: boolean;
  /** A refused dial of a running route may mean Boat archived the VM (cloud/provider-stop.ts). */
  providerStop?: (route: WorkerRoute) => void;
  workerActivity?(binding: CloudV2WorkerBinding, idle: boolean, waiting?: { seq: number; chats: readonly string[] }, quietReports?: true): Promise<ActivityReply | null>;
  firstCommitPublished?(workspace: CloudV2Workspace, repository: string): Promise<void>;
  mintWorkerToken(workspaceId: string, bootId: string): string;
  wake(workspace: CloudV2Workspace): Promise<void>;
  answerOffline(workspace: CloudV2Workspace, frame: unknown): Promise<unknown | null>;
  logger?: Pick<Console, "warn">;
  timing?: (record: CloudV2TimingRecord) => void;
  now?: () => number;
  /** Waits between runtime-admission retries (tests drive it). */
  admissionWait?: (ms: number, signal: AbortSignal) => Promise<void>;
  retryBaseMs?: number; retryMaxMs?: number; idleMs?: number;
  /** Tests shorten a connect window and drive the dial backoff's clock. */
  connectWindowMs?: number; dialBackoff?: WorkerDialBackoff;
  /** CLOUD_V2_DEPLOY_DRAIN: at SIGTERM each room with a Mac attached closes 1013 relay_restarting at its own point in the
   * drain's window, as account-stream sockets and device streams do, instead of all at once when the drain ends. */
  drain?: Pick<DeployDrain, "enroll">;
  /** Tests shorten the route refresh after failed dials, and how long a stopping workspace's route may fail its Stop. */
  routeRefreshMs?: number; stopUnreachableMs?: number; dialTimeoutMs?: number; refusedRereadMs?: number;
};
type ConfigFlight = { worker: WebSocket; requested: boolean; force: boolean; promise: Promise<boolean> };
type DeliveredPrompt = { worker: WebSocket; agentId?: string };
type Authority = "allowed" | "revoked" | "unavailable";
type ClientReadProof = { worker: WebSocket; contextId: string; revision: number; until: number };
type RelayClient = { ws: WebSocket; cutRevision?: boolean; attachmentResume?: boolean; fileSizes?: boolean; interactionResults?: boolean; mergePreview?: boolean; setupRerun?: boolean; mcpFormFields?: boolean; contextCompact?: boolean; sessionId: string | null; grant?: CloudV2AppGrant; contextId?: string; tokenTimer?: NodeJS.Timeout;
  rollover?: boolean; authSent?: boolean; readProof?: ClientReadProof; openedOn?: WebSocket; opening?: Promise<boolean>;
  /** Offered prompt-receipts-v1; `receiptsAdmitted` once its admission completed and its stream frame was sent. */
  receipts?: boolean; receiptsAdmitted?: boolean;
  /** An open admitted while no carrier was ready keeps its own connect deadline while it shares the room's connect. */
  connectBy?: number; connectTimer?: NodeJS.Timeout };
type ReceiptOutput = CloudPromptReceiptFrame | CloudPromptReceiptStreamFrame;
type Room = {
  workspace: CloudV2Workspace; accessEpoch: string; revoked: boolean; acting?: boolean;
  worker: WebSocket | null; ready: boolean; loginRevision: string | null; configAt: number;
  workerBinding?: CloudV2WorkerBinding;
  runtimeUpdateHints?: boolean;
  lastPersonActivityMarkAt?: number;
  pendingPersonActivityAt?: number;
  personActivityMarkFailed?: boolean;
  configFlight?: ConfigFlight; dialing?: Promise<void>; idleTimer?: NodeJS.Timeout;
  authorityFlight?: Promise<Authority>; authorityCheckAt: number;
  /** App frames and the relay's own re-checks skip the read until this time, at this security revision. */
  authorizedUntil?: number; authorizedRevision?: number; authorizedProof?: CloudSourceProof;
  /** The app-access entry of the read that set this window, the sessions it found live, and when a hit was last counted. */
  authorityEntry?: WorkerSessionCacheEntry; authoritySessions?: ReadonlySet<string>; authoritySparedUntil?: number;
  /** Ends a connect retry wait early; a hint that lands outside the wait is kept. */
  retryNow?: () => void; readyHinted?: boolean;
  /** Explicit opens (wake tickets) whose one dial through the worker dial backoff is still unused; it survives a
   * carried window and ends once used or when its open leaves. */
  dialBypass?: Set<string>;
  /** Waiting out a dial hold; proof of life, an explicit open, Stop or the last open leaving ends the wait early. */
  holding?: boolean;
  /** This connect window's routes not to dial until the time given: their worker refused the grant (another boot than
   * the one the route names answered), or, for a stopping workspace, failed its Stop for `STOP_UNREACHABLE_MS` (never
   * again). */
  spentRoutes?: Map<string, number>;
  /** Waiting, with every boot the route names spent, for a new boot; `bootHinted` when a hello came first. */
  awaitingBoot?: boolean; bootHinted?: boolean;
  /** Counts proof of life seen by this room; a failed dial started before a later proof is not recorded. */
  proofs?: number;
  /** End of the current connect window: fixed when it starts from the deadlines of the opens and Stops it serves,
   * or one window for a redial of attached clients. Later opens do not extend it; only the first Stop to join does. */
  connectUntil?: number; connectExtended?: boolean;
  /** Each pending Stop's own connect deadline; it outlives the Mac clients a transition to stopping closes. */
  stopBy?: Map<string, number>;
  readyWaitAbort?: AbortController;
  clients: Map<string, RelayClient>; queued: Map<string, unknown[]>;
  admitting: Map<string, WebSocket>;
  delivered: Map<string, Map<string, DeliveredPrompt>>;
  forwarding?: Map<string, Promise<void>>;
  archiveStops?: Set<string>;
  stops: Map<string, (ok: boolean) => void>; abort: AbortController; wakeRequested: boolean; wakeAllowed: boolean;
  receiptQueue?: ReceiptOutput[]; receiptDraining?: boolean;
  /** CLOUD_V2_DEPLOY_DRAIN: leaves the deploy drain once the room has gone, or, once the drain reached it
   * (`drainReached`), once its last Stop has finished. */
  drained?: (() => void) | undefined; drainReached?: boolean;
};
function reject(socket: Duplex): void {
  socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
}
type TerminalWrite = { sessionId: string; data: string; inputSource?: unknown; source?: unknown; id?: unknown; timestamp?: unknown };
/** relay_window counters split app frames, and the authority reads they start, by what they ask the worker for.
 * Counts only: a frame's content never reaches the timing line. */
type FrameClass = "Read" | "Write" | "Chat" | "Terminal";
function frameClass(frame: unknown): FrameClass {
  const type = (frame as { type?: unknown } | null)?.type;
  if (typeof type === "string" && type.startsWith("PTY_")) return "Terminal";
  if (typeof type === "string" && type.startsWith("AGENT_")) return "Chat";
  return cloudClientReadFrame(frame) ? "Read" : "Write";
}
type AuthorityCause = FrameClass | "Output" | "Other";

function terminalWrite(frame: unknown): TerminalWrite | null {
  const write = frame as { type?: unknown; sessionId?: unknown; data?: unknown } | null;
  return write?.type === "PTY_WRITE" && typeof write.sessionId === "string" && typeof write.data === "string"
    ? write as TerminalWrite : null;
}
function startsCommand(frame: unknown): frame is { id: string; sessionId: string } {
  const create = frame as { type?: unknown; id?: unknown; sessionId?: unknown; command?: { run?: unknown } } | null;
  return create?.type === "PTY_CREATE" && typeof create.id === "string" && typeof create.sessionId === "string" && typeof create.command?.run === "string";
}
const gitActions = new Set<string>(CLOUD_V2_CLIENT_OPERATIONS.filter(op => op.startsWith("git.") && op !== "git.status"));
function personInput(frame: unknown, write: TerminalWrite | null): boolean {
  if (write) return write.source === "browser" && typeof write.id === "string" && Number.isFinite(write.timestamp) &&
    !!write.sessionId && !!write.data && (write.inputSource === "user" || write.inputSource === undefined);
  const request = frame as { type?: unknown; id?: unknown; op?: unknown; params?: { fetch?: unknown; abort?: unknown; resume?: { probe?: unknown } } } | null;
  if (!request || typeof request.id !== "string" || !request.id || request.id.length > 256) return false;
  if (request.type === "AGENT_PROMPT" || request.type === "AGENT_STEER") return true;
  if (request.type === "PTY_CREATE") return startsCommand(frame);
  if (request.type !== "WORKSPACE_REQUEST" || typeof request.op !== "string") return false;
  if (request.op === "git.repoBranchCatalog") return request.params?.fetch === true;
  // An upload counts while its pieces arrive. One that a person left behind sends none.
  if (request.op === "attachment.write") return request.params?.abort !== true && request.params?.resume?.probe !== true;
  return request.op === "file.write" || request.op === "workspace.prepareGithub" || request.op === "workspace.rerunSetup" || gitActions.has(request.op);
}
function parse(data: RawData): unknown {
  return JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : Buffer.concat(data as Buffer[]).toString("utf8"));
}
/** Whether the frame was handed to the socket (false when closed or refused by the size and buffer guard). */
function send(socket: WebSocket | null, value: unknown): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  const payload = JSON.stringify(value);
  if (Buffer.byteLength(payload) > CLOUD_V2_MAX_FRAME_BYTES || socket.bufferedAmount > 4 * 1024 * 1024) { socket.terminate(); return false; }
  socket.send(payload, error => { if (error) socket.terminate(); });
  return true;
}
function acceptsWork(workspace: CloudV2Workspace): boolean {
  return !workspace.archivedAt && ["creating", "starting", "running"].includes(workspace.state);
}

export class CloudV2Relay implements PromptReceiptSink {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: CLOUD_V2_MAX_FRAME_BYTES, perMessageDeflate: false,
    handleProtocols: protocols => !protocols.has(CLOUD_V2_BRIDGE_PROTOCOL) ? false
      : this.deps.promptReceipts && protocols.has(CLOUD_PROMPT_RECEIPTS_PROTOCOL) ? CLOUD_PROMPT_RECEIPTS_PROTOCOL
        : protocols.has(CLOUD_V2_EXPLICIT_WAKE_PROTOCOL) ? CLOUD_V2_EXPLICIT_WAKE_PROTOCOL : CLOUD_V2_BRIDGE_PROTOCOL });
  private readonly rooms = new Map<string, Room>();
  private readonly ping = setInterval(() => this.heartbeat(), 30_000);
  private securityRevision = 0;
  private readonly unsubscribeSecurity: (() => void) | undefined;
  private readonly alive = new WeakSet<WebSocket>();
  /** Sockets the heartbeat ended for a missed pong (their close is a 1006 with no reason). */
  private readonly unanswered = new WeakSet<WebSocket>();
  private closed = false;
  private promptNotificationsHealthy = false;
  private promptReceiptsHealthy = false;
  private readonly clock = () => this.deps.now?.() ?? Date.now();
  private readonly metrics: HotPathMetrics;
  private readonly dialBackoff: WorkerDialBackoff;

  constructor(private readonly deps: CloudV2RelayDeps) {
    this.dialBackoff = deps.dialBackoff ?? new WorkerDialBackoff();
    this.metrics = new HotPathMetrics("relay_window", record => this.deps.timing?.(record), this.clock);
    this.ping.unref();
    // A pooled LISTEN socket can carry the async context of an earlier WorkOS
    // operation whose provider lock has ended. These reads belong to the relay.
    this.unsubscribeSecurity = deps.securityEvents?.subscribe(AsyncResource.bind(() => {
      this.securityRevision++; this.revalidate();
    }, "cloud-v2-security-wake"), "authority");
    void deps.securityEvents?.start().catch(() => this.revalidate());
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const bridge = BRIDGE_PATH.exec(new URL(request.url ?? "/", "http://relay").pathname);
    if (!bridge) return false;
    void this.admitApp(bridge[1]!, request, socket, head);
    return true;
  }

  close(): void {
    this.closed = true; clearInterval(this.ping); this.unsubscribeSecurity?.();
    for (const room of this.rooms.values()) this.revoke(room, 1013, "relay_restarting");
    this.rooms.clear(); this.server.close(); this.metrics.close();
  }

  /** Best-effort latency hint only. Explicit enqueue owns wake; no app, room
   * or worker connection is created to deliver this notification. */
  hintPrompts(workspaceId: string): void {
    const room = this.rooms.get(workspaceId);
    if (!this.closed && room?.ready && !room.revoked) send(room.worker, { t: "prompts" });
  }

  async revokeContexts(workspaceId: string, frames: Array<{ contextId: string; reason: CloudV2ContextReason; bootId: string }>): Promise<void> {
    if (this.closed || !frames.length) return;
    const room = this.rooms.get(workspaceId);
    if (room?.ready && room.acting && room.worker && room.workerBinding) {
      for (const frame of frames) if (frame.bootId === room.workerBinding.bootId) {
        send(room.worker, { t: "revoke-context", contextId: frame.contextId, reason: frame.reason });
        for (const [id, client] of room.clients) if (client.contextId === frame.contextId) {
          this.detachApp(room, id);
          client.ws.close(frame.reason === "access_revoked" ? 4001 : 1013,
            frame.reason === "access_revoked" ? "access_revoked" : "execution_context_unavailable");
        }
      }
      return;
    }
    // A polling worker may have no desktop room. This control-only connection
    // releases authority; it never wakes the VM or sends configuration.
    const route = await this.deps.workerRoute(workspaceId);
    if (!route?.bootId || !route.url || !route.token || route.workspace.state !== "running") return;
    const selected = frames.filter(frame => frame.bootId === route.bootId);
    if (!selected.length) return;
    const worker = await dialWorker(route, this.deps.mintWorkerToken(workspaceId, route.bootId));
    try {
      const current = await this.deps.workerRoute(workspaceId);
      if (this.closed || !workerSupportsActingUser(worker) || current?.bootId !== route.bootId ||
        current.workerTokenHash !== route.workerTokenHash || current.accessEpoch !== route.accessEpoch) return;
      for (const frame of selected) await new Promise<void>((resolve, reject) => {
        worker.send(JSON.stringify({ t: "revoke-context", contextId: frame.contextId, reason: frame.reason }), error => error ? reject(error) : resolve());
      });
    } finally { worker.close(1000); }
  }

  /** A LISTEN gap restores HTTPS delivery before the socket itself is lost. */
  promptNotifications(healthy: boolean): void {
    this.promptNotificationsHealthy = healthy;
    for (const room of this.rooms.values()) {
      this.offerPush(room);
      if (healthy) this.hintPrompts(room.workspace.id);
    }
  }

  wantsPromptReceipts(workspaceId: string): boolean {
    const room = this.rooms.get(workspaceId);
    return !this.closed && !!room && !room.revoked && [...room.clients.values()].some(client => client.receiptsAdmitted);
  }

  promptReceipt(workspaceId: string, frame: CloudPromptReceiptFrame): void {
    const room = this.rooms.get(workspaceId);
    if (room && this.wantsPromptReceipts(workspaceId)) this.queueReceipt(room, frame);
  }

  /** Notices committed while the LISTEN session was gone are lost: each receiving client reads once on resync. */
  promptReceiptStream(healthy: boolean): void {
    this.promptReceiptsHealthy = healthy;
    for (const room of this.rooms.values()) if (this.wantsPromptReceipts(room.workspace.id))
      this.queueReceipt(room, { type: "CLOUD_PROMPT_RECEIPTS", state: healthy ? "resync" : "paused" });
  }

  /** In order, behind the room's authority window and its one shared read. A frame that cannot follow its
   * predecessors becomes a resync, never a silent gap; send() ends a socket whose buffer overflows. */
  private queueReceipt(room: Room, frame: ReceiptOutput): void {
    const queue = room.receiptQueue ??= [];
    if (queue.length >= MAX_QUEUED_RECEIPT_FRAMES) queue.splice(0, queue.length, { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" });
    else queue.push(frame);
    if (!room.receiptDraining) void this.drainReceipts(room);
  }

  private async drainReceipts(room: Room): Promise<void> {
    room.receiptDraining = true;
    try {
      while (room.receiptQueue?.length && !room.revoked && !this.closed) {
        let fresh = this.fresh(room);
        for (let attempt = 0; !fresh && attempt < OUTPUT_AUTHORITY_ATTEMPTS; attempt++) {
          if (await this.current(room) !== "allowed") { room.receiptQueue = []; return; }
          fresh = this.fresh(room);
        }
        const frames = room.receiptQueue.splice(0);
        for (const [id, client] of room.clients) if (client.receiptsAdmitted) {
          if (!fresh) { this.detachApp(room, id); client.ws.close(1013, "workspace_verification_unavailable"); continue; }
          for (const frame of frames) if (!send(client.ws, frame)) break;
        }
      }
    } catch {
      room.receiptQueue = [];
      for (const [id, client] of room.clients) if (client.receiptsAdmitted) { this.detachApp(room, id); client.ws.close(1011, "relay_unavailable"); }
    } finally { room.receiptDraining = false; }
  }

  private offerPush(room: Room): void {
    if (!this.closed && room.ready && !room.revoked && room.worker && room.workerBinding &&
        this.deps.workerActivity && workerSupportsPush(room.worker))
      send(room.worker, { t: "push", prompts: this.promptNotificationsHealthy, ...(room.runtimeUpdateHints ? { runtimeUpdate: true } : {}) });
  }

  /** Best-effort latency hint: a room waiting for this workspace's worker
   * retries now instead of after its backoff. Polling remains the fallback. */
  hintReady(workspaceId: string): void {
    const room = this.proved(workspaceId);
    if (this.closed || !room?.dialing || room.ready || room.revoked) return;
    room.readyHinted = true; room.retryNow?.();
  }

  /** A worker said hello for a boot: a connect whose route's boots all refused its grant reads the route again now. */
  hintBoot(workspaceId: string): void {
    const room = this.rooms.get(workspaceId);
    if (this.closed || !room?.dialing || room.ready || room.revoked || !room.spentRoutes) return;
    room.bootHinted = true;
    if (room.awaitingBoot) room.retryNow?.();
  }

  /** An authenticated outbound request from the worker: the next open dials instead of waiting out a backoff. */
  workerActive(workspaceId: string): void {
    const room = this.proved(workspaceId);
    if (room?.holding) room.retryNow?.();
  }
  private proved(workspaceId: string): Room | undefined {
    this.dialBackoff.clear(workspaceId);
    const room = this.rooms.get(workspaceId);
    if (room) room.proofs = (room.proofs ?? 0) + 1;
    return room;
  }

  /** Used by lifecycle replicas too: Stop must work when no app is attached. */
  async stopWorkspace(workspace: CloudV2Workspace, timeoutMs = 25_000): Promise<boolean> {
    const epoch = await this.deps.store.accessEpoch(workspace.id);
    if (epoch === null || this.closed) return false;
    const room = this.room(workspace, epoch);
    if (!room) return false;
    room.readyWaitAbort?.abort();
    clearTimeout(room.idleTimer); delete room.idleTimer;
    return new Promise(resolve => {
      const id = randomUUID();
      const timer = setTimeout(() => finish(false), timeoutMs);
      const window = this.deps.connectWindowMs ?? CONNECT_WINDOW_MS, stopBy = Date.now() + window;
      // A Stop the connect window outlives ends at its own deadline, as an open does; the last one the window ends.
      const due = setTimeout(() => { if (!room.ready && room.dialing && (room.connectUntil ?? 0) > stopBy) finish(false); }, window);
      due.unref();
      const finish = (ok: boolean) => {
        clearTimeout(timer); clearTimeout(due); room.stops.delete(id); room.stopBy?.delete(id); room.archiveStops?.delete(id);
        if (room.drainReached && !room.stops.size) room.drained?.();
        this.idle(room); resolve(ok);
      };
      room.stops.set(id, finish);
      (room.stopBy ??= new Map()).set(id, stopBy);
      // Only the first Stop to join a window extends it; later ones carry into the next window with their own deadlines.
      if (room.dialing && !room.connectExtended && stopBy > (room.connectUntil ?? 0)) { room.connectUntil = stopBy; room.connectExtended = true; }
      if (workspace.archivedAt) (room.archiveStops ??= new Set()).add(id);
      if (room.ready) send(room.worker, { t: "stop", id, ...(room.worker && workspace.archivedAt && workerSupportsRepositoryBehavior(room.worker) ? { archive: true } : {}) });
      else { if (room.holding) room.retryNow?.(); this.ensureConnected(room); }
    });
  }

  private room(workspace: CloudV2Workspace, accessEpoch: string): Room | null {
    let room = this.rooms.get(workspace.id);
    if (room && room.accessEpoch !== accessEpoch) {
      // An old admission may finish after a new ticket established a successor.
      // Never let the stale read revoke that newer room.
      if (BigInt(accessEpoch) < BigInt(room.accessEpoch)) return null;
      this.revoke(room); room = undefined;
    }
    if (!room) {
      const created: Room = { workspace, accessEpoch, revoked: false, worker: null, ready: false, loginRevision: null, configAt: 0, authorityCheckAt: 0,
        clients: new Map(), admitting: new Map(), queued: new Map(), delivered: new Map(), stops: new Map(), abort: new AbortController(), wakeRequested: false, wakeAllowed: false };
      this.rooms.set(workspace.id, created);
      created.drained = this.deps.drain?.enroll(() => this.drainRoom(created));
      room = created;
    }
    return room;
  }

  private revoke(room: Room, code = 1013, reason = "workspace_verification_unavailable"): void {
    this.flushPersonActivity(room);
    room.revoked = true; room.ready = false; room.abort.abort(); room.queued.clear(); room.delivered.clear(); clearTimeout(room.idleTimer);
    room.worker?.close(code, reason); room.worker = null;
    for (const finish of room.stops.values()) finish(false);
    for (const { ws } of room.clients.values()) ws.close(code, reason);
    for (const ws of room.admitting.values()) ws.close(code, reason);
    if (this.rooms.get(room.workspace.id) === room) this.rooms.delete(room.workspace.id);
    room.drained?.();
  }

  /** A deploy's drain reached this room: a Mac attached or attaching reopens on the next replica, as at close(). A Stop
   * in flight keeps the room's worker, since the worker flushes the turn's final rows before it acks: only the Macs are
   * closed, and the room leaves the drain once its last Stop has finished, so the shutdown after the drain waits for it
   * (up to the drain's grace). close() ends whatever is left once the drain is over. */
  private drainRoom(room: Room): void {
    if (this.rooms.get(room.workspace.id) !== room || room.revoked) { room.drained?.(); return; }
    if (!room.stops.size) {
      if (room.clients.size || room.admitting.size) this.revoke(room, 1013, "relay_restarting");
      else room.drained?.();
      return;
    }
    room.drainReached = true;
    for (const { ws } of room.clients.values()) ws.close(1013, "relay_restarting");
    for (const ws of room.admitting.values()) ws.close(1013, "relay_restarting");
  }

  private fresh(room: Room): boolean {
    if (room.revoked || room.authorizedRevision !== this.securityRevision) return false;
    const now = this.deps.now?.() ?? Date.now();
    if (now < (room.authorizedUntil ?? 0)) return true;
    if (this.deps.appAccess?.cache.mode !== "on" || !this.entryHolds(room)) return false;
    // One hit per window it spares, not per frame.
    if (now >= (room.authoritySparedUntil ?? 0)) { this.deps.appAccess.cache.counters.hits += 1; room.authoritySparedUntil = now + LEGACY_AUTHORITY_WINDOW_MS; }
    return true;
  }
  /** A creator room's entry is still current: nothing invalidated it, it has not aged out, and its subscription is proven. */
  private entryHolds(room: Room): boolean {
    const access = this.deps.appAccess, entry = room.authorityEntry;
    if (!access || !entry) return false;
    if (!room.acting && access.cache.still(appAccessKey(room.workspace.id), entry)) return true;
    delete room.authorityEntry;
    return false;
  }
  private forget(room: Room): void { delete room.authorizedUntil; delete room.authorityEntry; }
  /** The relay's own re-checks share the app frame window; outside it they read. */
  private current(room: Room): Promise<Authority> {
    return this.fresh(room) ? Promise.resolve("allowed") : this.authorized(room);
  }
  private authorized(room: Room, admittingSessionId: string | null = null, admission = false, cause: AuthorityCause = "Other"): Promise<Authority> {
    if (!admission && room.authorityFlight) return room.authorityFlight;
    this.metrics.count(room.workspace.id, `authority${admission ? "Admission" : cause}`);
    const flight = this.authorize(room, admittingSessionId, admission).finally(() => {
      if (room.authorityFlight === flight) delete room.authorityFlight;
    });
    if (!admission) room.authorityFlight = flight;
    return flight;
  }

  private async authorize(room: Room, admittingSessionId: string | null, admission: boolean): Promise<Authority> {
    if (room.revoked || this.closed) return "unavailable";
    const revision = this.securityRevision;
    const readStartedAt = this.deps.now?.() ?? Date.now();
    const sessions = new Set([...room.clients.values()].flatMap(client => client.sessionId ? [client.sessionId] : []));
    if (admittingSessionId) sessions.add(admittingSessionId);
    let snapshot, cached: AppAccessRead | null | undefined;
    const access = this.deps.appAccess;
    // Shadow: whether the cache would have answered this reread from memory, and with what.
    const served = access?.cache.mode === "shadow" && !admission && room.authorizedRevision === revision && this.entryHolds(room)
      ? { entry: room.authorityEntry!, sessions: room.authoritySessions } : undefined;
    const begun = access && !admission && !room.acting && access.cache.healthy() ? access.cache.begin() : undefined;
    try {
      if (begun) { cached = await access!.read(room.workspace.id, [...sessions]); snapshot = cached?.snapshot ?? null; }
      else snapshot = await this.deps.store.appAccessSnapshot(room.workspace.id, room.acting ? [] : [...sessions]);
    }
    catch {
      if (!admission) this.revoke(room, 1013, "workspace_verification_unavailable");
      return "unavailable";
    }
    if (served) {
      const reason = appAccessMismatch(served.entry, served.sessions, sessions, snapshot);
      if (reason) access!.cache.mismatch(room.workspace.id, reason);
    }
    if (room.revoked) return "unavailable";
    if (revision !== this.securityRevision) return this.authorize(room, admittingSessionId, admission);
    if (!snapshot || snapshot.accessEpoch !== room.accessEpoch) { this.revoke(room); return "unavailable"; }
    const live = new Set(snapshot.activeSessionIds);
    for (const [id, client] of room.clients) {
      // A new admission may have joined while this read was in flight. Its
      // own proof, not an older snapshot that omitted it, controls that client.
      if (!room.acting && client.sessionId && sessions.has(client.sessionId) && !live.has(client.sessionId)) {
        this.detachApp(room, id);
        client.ws.close(4001, "access_revoked");
      }
    }
    if (!room.acting && admittingSessionId && !live.has(admittingSessionId)) return "revoked";
    const proof = snapshot.loginRevision !== undefined ? { accessEpoch: snapshot.accessEpoch, loginRevision: snapshot.loginRevision } : undefined;
    let clientsUntil: number | undefined;
    // An acting room's window covers only the clients whose authority this read checked.
    const checked = new Set(room.clients.values()), acting = !!(room.acting && this.deps.execution);
    if (room.acting && this.deps.execution) {
      const execution = this.deps.execution;
      // Each client's check is independent, so a second device does not wait behind the first's reads.
      await Promise.all([...room.clients].map(async ([id, client]) => {
        try {
          if (!client.grant?.execution) throw new HttpError(409, "actor_changed", "Client authority is no longer current");
          let until: number;
          if (client.contextId) {
            const worker = room.worker, { context, proof } = await execution.clients.current(room.workspace.id, client.contextId);
            until = Math.min(context.expires_at.getTime(), context.client_token_expires_at?.getTime() ?? Infinity,
              proof.until, client.grant.execution.tokenEnd);
            if (worker && context.kind === "client" && !context.operation && !context.sync_device_id)
              this.rememberRead(room, id, worker, { contextId: context.id, revision, until });
            else delete client.readProof;
          }
          else {
            const proof = await execution.clients.validateGrant(room.workspace.id, client.grant);
            until = Math.min(proof.until, client.grant.execution.tokenEnd);
          }
          clientsUntil = Math.min(clientsUntil ?? Infinity, until);
        } catch (error) { this.refuseExecutionClient(room, id, error); }
      }));
    }
    room.authorityCheckAt = clientsUntil ?? readStartedAt + LEGACY_AUTHORITY_WINDOW_MS;
    if (room.revoked) return "revoked";
    if (revision !== this.securityRevision) return this.authorize(room, admittingSessionId, admission);
    if (snapshot.validUntil !== undefined) {
      if (snapshot.validUntil <= (this.deps.now?.() ?? Date.now())) return this.authorize(room, admittingSessionId, admission);
      room.authorityCheckAt = Math.min(room.authorityCheckAt, snapshot.validUntil);
    }
    // Repair a missed configuration notification only when the workspace is
    // actually used. The activity carrier repairs the worker independently.
    if (!admission && room.ready && room.worker && !room.configFlight &&
      ((snapshot.loginRevision !== undefined && snapshot.loginRevision !== room.loginRevision) || Date.now() - room.configAt >= CONFIG_REFRESH_MS)) {
      const ws = room.worker;
      void this.refreshConfig(room, ws, Date.now() - room.configAt >= CONFIG_REFRESH_MS).catch(() => ws.close(1011, "config_unavailable"));
    }
    if (!admission && revision === this.securityRevision && !room.revoked) {
      // A client admitted during this read is not in its expiry; the next frame re-reads.
      if ([...room.clients.values()].every(client => (!acting || checked.has(client)) && (!client.sessionId || sessions.has(client.sessionId)))) {
        room.authorizedUntil = Math.min(room.authorityCheckAt, snapshot.validUntil ?? Infinity);
        room.authorizedRevision = revision;
        if (snapshot.loginRevision !== undefined) room.authorizedProof = { accessEpoch: snapshot.accessEpoch, loginRevision: snapshot.loginRevision };
        else delete room.authorizedProof;
        delete room.authorityEntry;
        const creatorUserId = room.workspace.creatorUserId;
        // Only a creator room's window is the legacy one; an acting room's clients bound their own.
        if (begun && cached && clientsUntil === undefined && creatorUserId && snapshot.loginRevision !== undefined) {
          const entry = access!.cache.store(appAccessKey(room.workspace.id), begun, { known: "*", scopes: cached.scopes, remainingMs: cached.remainingMs,
            session: { id: room.workspace.id, organizationId: room.workspace.organizationId, creatorUserId, state: room.workspace.state,
              accessEpoch: snapshot.accessEpoch, loginRevision: snapshot.loginRevision } });
          if (entry) { room.authorityEntry = entry; room.authoritySessions = live; }
        }
      } else this.forget(room);
    }
    return "allowed";
  }
  private revalidate(): void { for (const room of this.rooms.values()) { this.forget(room); void this.authorized(room); } }
  readonly revalidateSources = AsyncResource.bind((scope: { organizationId?: string; ownerUserId?: string }): void => {
    this.securityRevision++;
    for (const room of this.rooms.values()) if ((!scope.organizationId || room.workspace.organizationId === scope.organizationId) &&
      (!scope.ownerUserId || room.workspace.creatorUserId === scope.ownerUserId || room.acting)) { this.forget(room); void this.authorized(room); }
  }, "cloud-v2-source-wake");
  private watch(socket: WebSocket): void { this.alive.add(socket); socket.on("pong", () => this.alive.add(socket)); }
  private heartbeat(): void {
    // Transport liveness is not a permission poll. Security/login notifications
    // and actual workspace traffic own their bounded authority refreshes.
    void this.deps.securityEvents?.start().catch(() => {});
    for (const room of this.rooms.values()) {
      if (this.clock() - (room.lastPersonActivityMarkAt ?? 0) >= PERSON_ACTIVITY_MARK_INTERVAL_MS) this.flushPersonActivity(room);
    }
    for (const room of this.rooms.values()) for (const socket of [room.worker, ...[...room.clients.values()].map(client => client.ws)]) {
      if (!socket || socket.readyState !== WebSocket.OPEN) continue;
      if (!this.alive.has(socket)) { this.unanswered.add(socket); socket.terminate(); continue; }
      this.alive.delete(socket); socket.ping();
    }
    if (this.deps.runtimeAdmission) for (const room of this.rooms.values()) for (const [id, { ws }] of room.clients) {
      if (ws.readyState === WebSocket.OPEN) void this.deps.runtimeAdmission.renewClient(room.workspace.id, id).catch(() => {});
    }
  }
  private wanted(room: Room): boolean { return !room.revoked && !this.closed && (room.clients.size > 0 || room.admitting.size > 0 || room.stops.size > 0); }
  private idle(room: Room): void {
    if (room.holding && !this.wanted(room)) room.retryNow?.();
    if (this.wanted(room) || room.revoked || room.idleTimer) return;
    room.idleTimer = setTimeout(() => {
      delete room.idleTimer;
      if (this.wanted(room)) return;
      this.flushPersonActivity(room);
      room.abort.abort(); room.revoked = true; room.worker?.close(1000); room.worker = null;
      if (this.rooms.get(room.workspace.id) === room) this.rooms.delete(room.workspace.id);
      room.drained?.();
    }, this.deps.idleMs ?? 30_000);
    room.idleTimer.unref();
  }
  private wake(room: Room): void {
    if (room.acting || room.wakeRequested || room.revoked || room.workspace.state !== "stopped") return;
    room.wakeRequested = true; this.proved(room.workspace.id);
    void this.deps.wake(room.workspace).catch(() => { room.wakeRequested = false; });
  }
  private ensureConnected(room: Room): void {
    if (room.dialing || room.ready || !this.wanted(room)) return;
    // A window that ran out hands opens and Stops with time left to the next window, which reads the route afresh.
    room.dialing = this.connect(room).finally(() => { delete room.dialing; })
      .then(carry => { if (carry) this.ensureConnected(room); });
  }
  /** Resolves true when its window ran out while opens or Stops it does not close still have time left. */
  private async connect(room: Room): Promise<boolean | undefined> {
    const finish = room.clients.size && ["creating", "starting", "stopped"].includes(room.workspace.state)
      ? this.deps.starts?.waiting(room.workspace.id, Date.now()) : undefined;
    if (!finish) return this.connectWindow(room);
    let attempts = 0, ready = false;
    try {
      // The room's dial flight owns this wait across windows, even after the workspace says running.
      let carry: boolean | undefined;
      do {
        const prior = attempts;
        carry = await this.connectWindow(room, (count, accepted) => {
          attempts = prior + count;
          if (accepted) { ready = true; finish("ready", Date.now(), attempts); }
        });
      } while (carry && room.clients.size && this.wanted(room));
      return carry;
    } finally {
      if (!ready) finish(room.clients.size && this.wanted(room) ? "failed" : "left", Date.now(), attempts);
    }
  }
  private async connectWindow(room: Room, progress?: (attempts: number, ready: boolean) => void): Promise<boolean | undefined> {
    const started = this.deps.now?.() ?? Date.now();
    // Opens and Stops bring their own deadlines; a redial for attached clients gets one window. The window is fixed
    // here so opens that keep arriving cannot stretch it: each ends, records its outcome and reads the route again.
    const opened = Date.now();
    let until = 0;
    for (const client of room.clients.values()) until = Math.max(until, client.connectBy ?? 0);
    for (const by of room.stopBy?.values() ?? []) until = Math.max(until, by);
    room.connectUntil = until > opened ? until : opened + (this.deps.connectWindowMs ?? CONNECT_WINDOW_MS); delete room.connectExtended;
    const deadline = () => room.connectUntil ?? 0;
    const boundedRoute = Boolean(this.deps.waitReady) && room.stops.size === 0;
    let snapshot: WorkerRoute | undefined;
    let routeReads = 0, gatewayFailures = 0, gatewayStarted: number | undefined, reroutes = 0, reread = false, routeReadAt = Date.now();
    let refreshMs = this.deps.routeRefreshMs ?? ROUTE_REFRESH_MS;
    const refusedRereadMs = this.deps.refusedRereadMs ?? REFUSED_BOOT_REREAD_MS;
    const refreshMaxMs = refreshMs * (ROUTE_REFRESH_MAX_MS / ROUTE_REFRESH_MS);
    /** When each stopping route first failed its Stop in this window. */
    const stopFailingSince = new Map<string, number>();
    delete room.spentRoutes; delete room.bootHinted;
    const waiting = this.deps.now?.() ?? Date.now();
    if (boundedRoute) {
      if (room.wakeAllowed) this.wake(room);
      const abort = new AbortController(); room.readyWaitAbort = abort;
      // Never past the window: a carried open may have only moments of its own deadline left.
      try { await this.deps.waitReady!(room.workspace, AbortSignal.any([room.abort.signal, abort.signal]), Math.min(50_000, Math.max(0, deadline() - Date.now()))); }
      catch { this.revoke(room); return; }
      finally { if (room.readyWaitAbort === abort) delete room.readyWaitAbort; }
    }
    const readyWaitMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - waiting);
    let lastFailure: { route: WorkerRoute; error: WorkerConnectionFailure; mark: number } | undefined, windowDialed = false, heldBack = false;
    for (let attempt = 0, attempts = 0; this.wanted(room) && Date.now() < deadline(); attempt++, attempts++) {
      if (await this.current(room) !== "allowed") return;
      progress?.(attempts + 1, false);
      // A reread keeps the route it replaces until it succeeds: a read that throws (a transient database error) is no
      // evidence the workspace stopped or its boot was replaced, so the connect retries that route on its backoff.
      let replaced: WorkerRoute | undefined;
      if (reread) { replaced = snapshot; snapshot = undefined; reread = false; }
      let ws: WebSocket | undefined;
      try {
        const reading = !snapshot;
        if (reading) routeReads++;
        let route: WorkerRoute | null;
        try { route = snapshot ?? await this.deps.workerRoute(room.workspace.id); }
        catch (error) {
          if (replaced) { snapshot = replaced; routeReadAt = Date.now(); }
          throw error;
        }
        if (reading) routeReadAt = Date.now();
        if (!route || route.accessEpoch !== room.accessEpoch) { this.revoke(room); return; }
        room.workspace = route.workspace; room.acting = route.executionMode === "active";
        if (!acceptsWork(route.workspace)) this.closeExplicitClients(room);
        if (!this.wanted(room)) return;
        if (route.workspace.state === "stopped") {
          // Losing a socket during idle Stop must not wake the VM again just
          // because an app stayed attached. Explicit opens or work may wake it.
          if (!room.wakeAllowed) return;
          this.wake(room);
        }
        else room.wakeRequested = false;
        // A stopped Boat route hangs instead of refusing; never dial it.
        // Running can precede the worker applying its initial configuration.
        const rotation = room.stops.size && route.stopBootIds?.length ? route.stopBootIds : [route.bootId];
        let bootId: string | null | undefined, spent = false;
        for (let offset = 0; offset < rotation.length && bootId === undefined; offset++) {
          const candidate = rotation[(attempts + offset) % rotation.length];
          if (candidate && this.spent(room, route, candidate)) spent = true;
          else bootId = candidate;
        }
        if (spent && bootId === undefined) {
          // Nothing left to dial on this route. A Stop of a stopping workspace ends now: the lifecycle stops the machine
          // either way. Otherwise the worker answering is another boot than the route names (a restart whose hello has
          // not landed): its hello, or the next read, brings the new boot; quick redials would only reach its limit.
          if (route.workspace.state === "stopping" && !room.clients.size) {
            for (const finish of [...room.stops.values()]) finish(false);
            return;
          }
          reread = true;
          if (room.bootHinted) delete room.bootHinted;
          else {
            room.awaitingBoot = true;
            try { if (await this.retryWait(room, Math.min(refusedRereadMs, Math.max(0, deadline() - Date.now())))) attempt = -1; }
            finally { delete room.awaitingBoot; delete room.bootHinted; }
          }
          continue;
        }
        if (boundedRoute) {
          if (!route.url || !route.token || !bootId || !(route.workspace.state === "running" || route.workspace.state === "stopping" && room.stops.size)) break;
          snapshot = route;
        }
        if (route.url && route.token && bootId && (route.workspace.state === "running" || (route.workspace.state === "stopping" && room.stops.size))) {
          // Opens of a route whose last connect window failed stay admitted and wait, inside their own deadlines,
          // for the hold to end, proof of life, an explicit open or Stop, then share one dial. Each open still
          // closes only at its own deadline, as today. Retries inside a connect window are not held. Until this
          // window's first dial, every refreshed route is checked again: an explicit open that ended the hold may
          // have left during the refresh.
          if (!windowDialed && !room.stops.size) {
            let hold = room.dialBypass?.size ? 0 : this.dialBackoff.remaining(route);
            if (hold > 0) {
              if (!heldBack) this.metrics.count(room.workspace.id, "dialsHeldBack");
              heldBack = true;
              while (hold > 0 && !room.stops.size && this.wanted(room) && Date.now() < deadline()) {
                room.holding = true;
                try { await this.retryWait(room, Math.min(hold, Math.max(0, deadline() - Date.now()))); }
                finally { delete room.holding; }
                hold = room.dialBypass?.size ? 0 : this.dialBackoff.remaining(route);
              }
              // Re-read: the proof may have come from a new boot or route.
              reread = boundedRoute; attempt = -1;
              continue;
            }
          }
          // The authority and route reads may have crossed the deadline: a route never dialed records nothing,
          // and an explicit open's unused dial carries into the next window.
          const timeoutMs = deadline() - Date.now();
          if (timeoutMs <= 0) break;
          delete room.dialBypass; windowDialed = true;
          const mark = room.proofs ?? 0;
          const dialStarted = this.deps.now?.() ?? Date.now();
          try {
            ws = await dialWorker(route, this.deps.mintWorkerToken(room.workspace.id, bootId),
              { timeoutMs: Math.min(timeoutMs, this.deps.dialTimeoutMs ?? timeoutMs), signal: room.abort.signal });
          } catch (error) {
            if (error instanceof WorkerConnectionFailure) {
              lastFailure = { route, error, mark };
              if (error.reason === "gateway") { gatewayFailures++; gatewayStarted ??= dialStarted; }
              this.deps.logger?.warn("[cloud-v2] carrier dial", { workspaceId: room.workspace.id.slice(0, 8), reason: error.reason,
                atMs: this.deps.now?.() ?? Date.now(), bootId,
                statusClass: error.statusClass, ...(error.status === undefined ? {} : { status: error.status, responseBodyClass: error.responseBodyClass }),
                durationMs: Math.max(0, Math.round((this.deps.now?.() ?? Date.now()) - dialStarted)), attempt: attempts + 1 });
              if (room.clients.size && route.workspace.state === "running") this.deps.liveRecovery?.failed(route, error);
              if (error.reason === "refused" && route.workspace.state === "running") this.deps.providerStop?.(route);
              // Once per connect window, after a few gateway refusals (about a second), well inside live recovery's
              // first window: the route is asked for again, and the next attempt reads and dials what came back. A stored
              // route that is refused or hangs is asked for at once, in the same once.
              const forgotten = this.deps.rerouteStored === true && !room.stops.size && addressForgotten(error);
              if ((forgotten || error.reason === "gateway" && gatewayFailures >= REROUTE_AFTER_GATEWAY_FAILURES) && !reroutes && this.deps.reroute
                  && route.workspace.state === "running") {
                reroutes++;
                reread = await this.deps.reroute(route).catch(() => false);
              }
              // A refused grant spends the route for this window; so does a stopping workspace whose route has failed
              // its Stop for a bounded time. One brief 502 is a worker restarting in its VM, and is retried.
              const refused = error.status !== undefined && GRANT_REFUSED.has(error.status), key = this.spentKey(route, bootId);
              if (route.workspace.state === "stopping" && (error.reason === "gateway" || error.reason === "timeout")) {
                const since = stopFailingSince.get(key) ?? dialStarted;
                stopFailingSince.set(key, since);
                if ((this.deps.now?.() ?? Date.now()) - since >= (this.deps.stopUnreachableMs ?? STOP_UNREACHABLE_MS))
                  (room.spentRoutes ??= new Map()).set(key, Infinity);
              } else if (refused) (room.spentRoutes ??= new Map()).set(key, Date.now() + refusedRereadMs);
              if (refused) reread = true;
              else if (Date.now() - routeReadAt >= refreshMs) { reread = true; refreshMs = Math.min(refreshMs * 2, refreshMaxMs); }
            }
            throw error;
          }
          lastFailure = undefined; this.dialBackoff.clear(room.workspace.id);
          void this.deps.liveRecovery?.connected(route).catch(() => {});
          const dialed = this.deps.now?.() ?? Date.now();
          if (!this.wanted(room) || await this.current(room) !== "allowed") { ws.terminate(); return; }
          if (boundedRoute) {
            routeReads++;
            const current = await this.deps.workerRoute(room.workspace.id);
            if (!current || current.bootId !== route.bootId || current.workerTokenHash !== route.workerTokenHash ||
                current.executionMode !== route.executionMode || current.recoveryAttemptId !== route.recoveryAttemptId ||
                current.accessEpoch !== route.accessEpoch || current.workspace.boatSandboxId !== route.workspace.boatSandboxId ||
                current.url !== route.url || current.token !== route.token ||
                !(current.workspace.state === "running" || current.workspace.state === "stopping" && room.stops.size)) {
              ws.terminate(); this.revoke(room); return;
            }
            room.workspace = current.workspace;
          }
          room.worker = ws; room.loginRevision = null;
          if (route.workerTokenHash && route.bootId === bootId) room.workerBinding = {
            workspaceId: room.workspace.id, bootId, accessEpoch: room.accessEpoch, workerTokenHash: route.workerTokenHash,
          };
          else delete room.workerBinding;
          this.attachWorker(room, ws);
          const controlOnly = !room.clients.size && room.stops.size > 0;
          if ((controlOnly || await this.refreshConfig(room, ws, true)) && room.worker === ws && ws.readyState === WebSocket.OPEN) {
            room.ready = true; room.wakeAllowed = false; delete room.readyHinted; delete room.dialBypass;
            for (const client of room.clients.values()) { clearTimeout(client.connectTimer); delete client.connectTimer; delete client.connectBy; }
            if (!controlOnly) this.offerPush(room);
            const at = this.deps.now?.() ?? Date.now();
            if (room.clients.size) progress?.(attempts + 1, true);
            emitCloudV2Timing(this.deps.timing, { workspaceId: room.workspace.id.slice(0, 8), phase: "relay_ready",
              durationMs: Math.max(0, Math.round(at - started)), dialMs: Math.max(0, Math.round(dialed - dialStarted)), configMs: Math.max(0, Math.round(at - dialed)),
              ...(boundedRoute ? { readyWaitMs: Math.round(readyWaitMs), routeReads, gatewayFailures, ...(reroutes ? { reroutes } : {}),
                gatewayWaitMs: gatewayStarted === undefined ? 0 : Math.max(0, Math.round(dialed - gatewayStarted)) } : {}),
              attempts: attempts + 1 });
            const forwarding: Promise<void>[] = [];
            for (const [clientId, client] of room.clients) {
              if (client.ws.readyState !== WebSocket.OPEN) continue;
              if (!await this.openClient(room, ws, clientId)) continue;
              for (const frame of room.queued.get(clientId) ?? []) forwarding.push(this.forward(room, ws, clientId, frame));
            }
            room.queued.clear();
            await Promise.all(forwarding);
            if (room.worker !== ws || room.revoked) return;
            for (const id of room.stops.keys()) send(ws, { t: "stop", id, ...(room.archiveStops?.has(id) && workerSupportsRepositoryBehavior(ws) ? { archive: true } : {}) });
            return;
          }
          ws.terminate();
          if (boundedRoute) break;
        }
      } catch {
        ws?.terminate();
        if (boundedRoute && (ws || !snapshot)) { this.revoke(room); return; }
        // Errors can include route headers; never log them.
      }
      const ms = Math.min(this.deps.retryMaxMs ?? (room.workspace.state === "running" ? 500 : 2000),
        (this.deps.retryBaseMs ?? 250) * 2 ** Math.min(attempt, 4));
      // A worker that has just become ready is retried from the base delay.
      if (await this.retryWait(room, Math.min(ms, Math.max(0, deadline() - Date.now())))) attempt = -1;
    }
    // Only a window that ran out while opens still wanted the worker is evidence; one they abandoned is not.
    if (lastFailure && !room.revoked && room.clients.size && !room.stops.size && Date.now() >= deadline() &&
        (room.proofs ?? 0) === lastFailure.mark && lastFailure.route.workspace.state === "running" &&
        BACKOFF_REASONS.has(lastFailure.error.reason)) this.dialBackoff.failed(lastFailure.route);
    if (!room.revoked && this.wanted(room)) {
      if (lastFailure && room.clients.size) void this.deps.liveRecovery?.exhausted(lastFailure.route, lastFailure.error).catch(() => {});
      // A window that ran out ends only what its own deadline ended; any other exit ends everyone, as before.
      const reason = this.unavailable(room), now = Date.now(), expired = now >= deadline();
      let carry = false;
      for (const client of room.clients.values()) {
        if (expired && (client.connectBy ?? 0) > now) carry = true;
        else this.closeApp(client.ws, 1013, reason);
      }
      for (const [id, finish] of room.stops) {
        if (expired && (room.stopBy?.get(id) ?? 0) > now) carry = true;
        else finish(false);
      }
      return carry && !this.closed;
    }
  }
  /** A route and boot as dialed: a refreshed route with another URL or port token is a different one. */
  private spent(room: Room, route: WorkerRoute, bootId: string): boolean { return (room.spentRoutes?.get(this.spentKey(route, bootId)) ?? 0) > Date.now(); }
  private spentKey(route: WorkerRoute, bootId: string): string { return `${bootId}\n${route.url ?? ""}\n${route.token ?? ""}`; }
  /** Resolves true when a ready hint, not the delay, ended the wait. */
  private retryWait(room: Room, ms: number): Promise<boolean> {
    if (room.readyHinted || room.abort.signal.aborted) {
      const hinted = room.readyHinted === true && !room.abort.signal.aborted;
      delete room.readyHinted; return Promise.resolve(hinted);
    }
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer); room.abort.signal.removeEventListener("abort", done);
        if (room.retryNow === done) delete room.retryNow;
        const hinted = room.readyHinted === true && !room.abort.signal.aborted;
        delete room.readyHinted; resolve(hinted);
      };
      const timer = setTimeout(done, ms);
      room.abort.signal.addEventListener("abort", done, { once: true });
      room.retryNow = done;
    });
  }
  private attachWorker(room: Room, ws: WebSocket): void {
    this.watch(ws);
    const binding = room.workerBinding;
    let activityPending = false, fileAnswered = false;
    type Output = Extract<ReturnType<typeof CloudV2WorkerFrameSchema.parse>, { t: "frame" }>;
    let pending: Output[] | undefined, queuedBytes = 0;
    const forward = (frame: Output) => {
      if (room.worker !== ws || room.revoked) return;
      const requestId = (frame.frame as { requestId?: unknown } | null)?.requestId;
      if (typeof requestId === "string") room.delivered.get(frame.clientId)?.delete(requestId);
      const response = frame.frame as { type?: string; op?: string; result?: { kind?: string; files?: unknown; base64?: unknown; publishedFirstCommit?: boolean; firstCommitRepository?: unknown } } | null;
      if (!fileAnswered && binding && response?.type === "WORKSPACE_RESPONSE" && response.result != null &&
          ((response.op === "file.tree" && Array.isArray(response.result.files)) ||
           (response.op === "file.read" && ["text", "image", "video", "binary"].includes(response.result.kind ?? "")) ||
           (response.op === "file.readRange" && typeof response.result.base64 === "string"))) {
        fileAnswered = true;
        try { this.deps.starts?.firstFile?.(binding.workspaceId, binding.bootId, Date.now()); } catch { /* Always forward the file. */ }
      }
      if (response?.type === "WORKSPACE_RESPONSE" && response.op === "git.push" && response.result?.publishedFirstCommit === true) {
        const named = response.result.firstCommitRepository;
        // Older workers omit the destination. Only a single-checkout workspace identifies it unambiguously.
        const repository = typeof named === "string" ? named : named === undefined && !room.workspace.folder ? room.workspace.repository : null;
        if (repository) void this.deps.firstCommitPublished?.(room.workspace, repository)
          .catch(() => this.deps.logger?.warn("[cloud-v2] could not mark ready copies stale after first push"));
      }
      if (RECEIPT_FRAME_TYPES.has((frame.frame as { type?: unknown } | null)?.type as string)) return;
      if (frame.clientId === "*") for (const { ws: client } of room.clients.values()) send(client, frame.frame);
      else send(room.clients.get(frame.clientId)?.ws ?? null, frame.frame);
    };
    ws.on("message", (data, binary) => {
      if (room.worker !== ws || room.revoked || ws.readyState !== WebSocket.OPEN) return;
      try {
        const frame = CloudV2WorkerFrameSchema.parse(binary ? null : parse(data));
        if (frame.t === "stop-ack") { room.stops.get(frame.id)?.(true); return; }
        if (frame.t === "activity" && binding && workerSupportsPush(ws) && this.deps.workerActivity) {
          if (activityPending) { ws.close(1013, "activity_backpressure"); return; }
          activityPending = true;
          // This proves the worker's current boot directly. An app session or
          // source outage must not suppress an active worker's idle-stop receipt.
          // live-waiting-v1: a set this connection was not offered is ignored and left unconfirmed; the worker keeps it pending.
          const waiting = frame.waiting && workerSupportsLiveWaiting(ws) && this.deps.liveWaiting ? frame.waiting : undefined;
          void (workerSupportsQuietReports(ws) ? this.deps.workerActivity(binding, frame.idle, waiting, true)
            : waiting ? this.deps.workerActivity(binding, frame.idle, waiting) : this.deps.workerActivity(binding, frame.idle)).then(reply => {
            if (room.worker !== ws || room.revoked || ws.readyState !== WebSocket.OPEN) return;
            if (!reply) { ws.close(1013, "worker_unavailable"); return; }
            send(ws, { t: "activity-reply", id: frame.id, ...reply, ...(waiting ? { waiting: waiting.seq } : {}) });
          }).catch(() => ws.close(1013, "activity_unavailable")).finally(() => { activityPending = false; });
          return;
        }
        if (frame.t !== "frame") { ws.close(4003, "invalid_carrier"); return; }
        // Keep normal streaming synchronous. Only buffer while a due authority
        // read is in flight, with both frame and byte bounds against a stalled DB.
        if (!pending && this.fresh(room)) { forward(frame); return; }
        const bytes = Array.isArray(data) ? data.reduce((sum, chunk) => sum + chunk.byteLength, 0) : data.byteLength;
        if ((pending?.length ?? 0) >= MAX_QUEUED_OUTPUT_FRAMES || queuedBytes + bytes > MAX_QUEUED_OUTPUT_BYTES) {
          pending = []; queuedBytes = 0; ws.close(1013, "relay_backpressure"); return;
        }
        queuedBytes += bytes;
        if (pending) { pending.push(frame); return; }
        pending = [frame];
        void (async () => {
          // An allowed read can still leave no window when a device attached during it: check the new
          // roster again (bounded) instead of treating that as failed verification.
          for (let attempt = 0; attempt < OUTPUT_AUTHORITY_ATTEMPTS; attempt++) {
            if (await this.authorized(room, null, false, "Output") !== "allowed") return;
            if (this.fresh(room)) { for (const output of pending ?? []) forward(output); return; }
          }
          ws.close(1013, "workspace_verification_unavailable");
        })().catch(() => ws.close(1013, "workspace_verification_unavailable")).finally(() => { pending = undefined; queuedBytes = 0; });
      } catch { ws.close(4003, "invalid_frame"); }
    });
    ws.on("close", code => {
      this.failDelivered(room, ws);
      if (room.worker !== ws) return;
      this.deps.logger?.warn("[cloud-v2] carrier closed", { workspaceId: room.workspace.id.slice(0, 8), code,
        atMs: this.deps.now?.() ?? Date.now(), bootId: room.workerBinding?.bootId,
        stage: room.ready ? "connected" : "configuration" });
      room.worker = null; room.ready = false; room.loginRevision = null; delete room.workerBinding;
      // A close during initial configuration is handled by connect's retry.
      if (!room.dialing) this.ensureConnected(room);
    });
  }

  private forward(room: Room, worker: WebSocket, clientId: string, frame: unknown): Promise<void> {
    const pending = room.forwarding ??= new Map();
    const operation = (pending.get(clientId) ?? Promise.resolve()).then(() => this.forwardCurrent(room, worker, clientId, frame));
    pending.set(clientId, operation);
    void operation.finally(() => { if (pending.get(clientId) === operation) pending.delete(clientId); }).catch(() => {});
    return operation;
  }

  private rememberRead(room: Room, clientId: string, worker: WebSocket,
    proof: { contextId: string; revision: number; until: number }): void {
    const client = room.clients.get(clientId);
    if (!client?.grant?.execution || client.contextId !== proof.contextId || room.worker !== worker || room.revoked || proof.revision !== this.securityRevision) return;
    client.readProof = { worker, contextId: proof.contextId, revision: proof.revision,
      until: Math.min(proof.until, client.grant.execution.tokenEnd) };
  }

  private currentRead(room: Room, clientId: string, worker: WebSocket): boolean {
    const client = room.clients.get(clientId), proof = client?.readProof, now = this.deps.now?.() ?? Date.now();
    return !!proof && !!client?.grant?.execution && this.fresh(room) && room.worker === worker && proof.worker === worker &&
      proof.contextId === client.contextId && proof.revision === this.securityRevision && client.ws.readyState === WebSocket.OPEN &&
      now < proof.until && now < client.grant.execution.tokenEnd;
  }

  private async forwardCurrent(room: Room, worker: WebSocket, clientId: string, frame: unknown): Promise<void> {
    const client = room.clients.get(clientId), epoch = room.accessEpoch, admitting = this.clock();
    if (!client || room.revoked || room.worker !== worker) return;
    // A queued request can land on a different worker from the one that served the window.
    const cut = frame as { type?: string; op?: string; params?: { expectedHistory?: unknown }; id?: unknown } | null;
    if (cut?.type === "WORKSPACE_REQUEST" && (cut.op === "messages.truncateFrom" || cut.op === "turns.reset") &&
        cut.params?.expectedHistory !== undefined && !workerSupportsCutRevision(worker)) {
      if (typeof cut.id === "string" && cut.id.length <= 256)
        send(client.ws, { type: "WORKSPACE_ERROR", source: "engine", id: randomUUID(), timestamp: Date.now(),
          requestId: cut.id, op: cut.op, code: "CLOUD_V2_UNSUPPORTED", message: "This workspace cannot check for newer messages yet." });
      return;
    }
    if (room.acting && this.deps.execution) {
      try {
        if (client.openedOn !== worker && !await this.openClient(room, worker, clientId)) return;
        const read = cloudClientReadFrame(frame);
        if (read && !this.currentRead(room, clientId, worker)) {
          const waited = this.clock();
          const allowed = await this.authorized(room, null, false, "Read");
          this.metrics.duration(room.workspace.id, "readAuthority", this.clock() - waited);
          if (allowed !== "allowed" || room.clients.get(clientId) !== client || room.worker !== worker || room.revoked) return;
        }
        if (read) {
          // A slow check must not extend the window or take a mutation lock for a read.
          if (!this.currentRead(room, clientId, worker)) { this.closeApp(client.ws, 1013, "workspace_verification_unavailable"); return; }
        } else {
          const forwarded = this.clock();
          try { await this.deps.execution.clients.forward(room.workspace.id, client.contextId!, frame); }
          finally { this.metrics.duration(room.workspace.id, "executionForward", this.clock() - forwarded); }
        }
      } catch (error) {
        const request = frame as { id?: string; type?: string; op?: string };
        if (terminalWrite(frame)) this.metrics.count(room.workspace.id, "terminalRefused");
        if (error instanceof HttpError && request.id) send(client.ws, { id: randomUUID(), source: "engine", timestamp: Date.now(),
          type: request.type === "AGENT_PROMPT" || request.type === "AGENT_STEER" ? "AGENT_ERROR" : "WORKSPACE_ERROR",
          requestId: request.id, ...(request.op ? { op: request.op } : {}), code: error.code, message: error.message });
        else this.refuseExecutionClient(room, clientId, error);
        return;
      }
    } else {
      const request = frame as { id?: unknown; type?: unknown; agentId?: unknown } | null;
      const legacySend = request?.type === "AGENT_PROMPT" || request?.type === "AGENT_STEER";
      if (legacySend && this.deps.retireLocalSender) {
        try {
          requireWorkspaceCreator(room.workspace);
          await this.deps.retireLocalSender(room.workspace.id, room.workspace.creatorUserId, epoch, client.sessionId);
        } catch { this.closeApp(client.ws, 1013, "workspace_verification_unavailable"); return; }
        if (room.revoked || room.worker !== worker || room.accessEpoch !== epoch || room.clients.get(clientId) !== client) return;
        if (await this.authorized(room, null, false, "Chat") !== "allowed" || room.worker !== worker || room.accessEpoch !== epoch || room.clients.get(clientId) !== client) return;
      }
      if (legacySend && typeof request.id === "string" && request.id.length <= 256) {
        const pending = room.delivered.get(clientId) ?? new Map<string, DeliveredPrompt>();
        if (pending.size >= MAX_QUEUED_FRAMES && !pending.has(request.id)) { this.closeApp(client.ws, 1013, "too_many_prompts"); return; }
        pending.set(request.id, { worker, ...(typeof request.agentId === "string" ? { agentId: request.agentId } : {}) });
        room.delivered.set(clientId, pending);
      }
    }
    if (room.revoked || room.worker !== worker || room.clients.get(clientId) !== client) return;
    // The relay already opened this client. After admission, keep its greeting here
    // so an older worker cannot reject a reconnect over the app's protocol version.
    if ((frame as { type?: unknown } | null)?.type === "CONNECTED") return;
    const write = terminalWrite(frame);
    const admitted = this.clock() - admitting;
    const handed = send(worker, { t: "frame", clientId, frame });
    if (handed && personInput(frame, write)) this.markPersonActivity(room);
    if (write) {
      // Admission (in a shared workspace, the per-write execution check) by mode; forwarded only when the worker
      // socket took the frame (the transport has no receipt).
      const mode = room.acting && this.deps.execution ? "Acting" : "Legacy";
      this.metrics.duration(room.workspace.id, `terminal${mode}Admit`, admitted);
      this.metrics.count(room.workspace.id, handed ? `terminal${mode}Forwarded` : "terminalDropped");
    }
  }

  private markPersonActivity(room: Room): void {
    const now = this.clock();
    room.pendingPersonActivityAt = now;
    if (room.lastPersonActivityMarkAt !== undefined && now - room.lastPersonActivityMarkAt < PERSON_ACTIVITY_MARK_INTERVAL_MS) return;
    this.flushPersonActivity(room);
  }

  private flushPersonActivity(room: Room): void {
    if (room.pendingPersonActivityAt === undefined) return;
    const now = this.clock(), ageMs = Math.max(0, now - room.pendingPersonActivityAt);
    delete room.pendingPersonActivityAt;
    room.lastPersonActivityMarkAt = now;

    void this.deps.store.markMachinePersonActivity?.(room.workspace.id, room.accessEpoch, ageMs).catch(() => {
      if (room.personActivityMarkFailed) return;
      room.personActivityMarkFailed = true;
      this.deps.logger?.warn("[cloud-v2] could not mark machine person activity", { workspaceId: room.workspace.id.slice(0, 8) });
    });
  }

  /** A no-timeout legacy prompt RPC cannot survive losing its reply channel.
   * Settle only frames actually forwarded to this socket. Wake/dial queues
   * belong to the successor and must not be rejected or replayed here. New
   * desktops recover durable turn outcomes through the HTTPS receipt. */
  private failDelivered(room: Room, worker: WebSocket): void {
    if (room.revoked) return;
    for (const [clientId, pending] of room.delivered) {
      for (const [requestId, request] of pending) if (request.worker === worker) {
        pending.delete(requestId);
        send(room.clients.get(clientId)?.ws ?? null, { id: randomUUID(), timestamp: Date.now(), source: "engine", type: "AGENT_ERROR",
          requestId, ...(request.agentId ? { agentId: request.agentId } : {}), code: "transport-closed",
          message: "The worker connection ended before this turn finished. Reconnect to check the turn." });
      }
      if (!pending.size) room.delivered.delete(clientId);
    }
  }

  /** Transactional notifications push committed credential changes. Actual
   * traffic also repairs a missed notification through its access snapshot. */
  readonly refreshLogins = AsyncResource.bind(async (scope?: { ownerUserId?: string; organizationId?: string }): Promise<void> => {
    await Promise.all([...this.rooms.values()].map(async room => {
      if (!room.ready || !room.worker || (scope && ((scope.ownerUserId && scope.ownerUserId !== room.workspace.creatorUserId) ||
          (scope.organizationId && scope.organizationId !== room.workspace.organizationId)))) return;
      const ws = room.worker;
      // Changed credentials are delivered only after a fresh authority read.
      this.forget(room);
      await this.refreshConfig(room, ws, Date.now() - room.configAt >= CONFIG_REFRESH_MS).catch(() => ws.close(1011, "config_unavailable"));
    }));
  }, "cloud-v2-login-wake");
  private refreshConfig(room: Room, ws: WebSocket, force: boolean): Promise<boolean> {
    const active = room.configFlight;
    if (active?.worker === ws) { active.requested = true; active.force ||= force; return active.promise; }
    const flight: ConfigFlight = { worker: ws, requested: true, force, promise: Promise.resolve(false) };
    room.configFlight = flight;
    flight.promise = this.loadConfig(room, flight).finally(() => { if (room.configFlight === flight) delete room.configFlight; });
    return flight.promise;
  }
  private async loadConfig(room: Room, flight: ConfigFlight): Promise<boolean> {
    const ws = flight.worker;
    do {
      flight.requested = false;
      const force = flight.force; flight.force = false;
      if (room.revoked || room.worker !== ws) return false;
      const revision = await this.deps.store.loginRevision(room.workspace.id);
      if (revision === null) { this.revoke(room); return false; }
      if (!force && revision === room.loginRevision) continue;
      if (await this.current(room) !== "allowed" || room.worker !== ws) return false;
      // Only a proof inside the fresh window lets source continuation reuse its lease.
      const config = await this.deps.config(room.workspace, "continuation", this.fresh(room) ? room.authorizedProof : undefined);
      if (config.actingUser === 1 && !workerSupportsActingUser(ws)) throw new Error("Shared execution requires worker support");
      const apiConfiguration = config.actingUser !== 1 && workerSupportsApi(ws) && this.deps.apiConfiguration
        ? await this.deps.apiConfiguration(room.workspace.id) : undefined;
      const localCommands = workerSupportsLocalCommands(ws) && config.promptOutbox === 1 && await this.deps.localCommandsEnabled?.(room.workspace.id);
      const offers = localCommands ? await this.deps.commandOffers?.(room.workspace.id) : undefined;
      const agentHandovers = config.actingUser !== 1 && workerSupportsAgentHandovers(ws) && await this.deps.handoversOffered?.(room.workspace.id);
      if (await this.current(room) !== "allowed" || room.worker !== ws) return false;
      if (revision !== await this.deps.store.loginRevision(room.workspace.id)) { flight.requested = true; flight.force = true; continue; }
      if (room.worker !== ws || room.revoked) return false;
      const { drive: _drive, api: _api, agentLogins, agentModels, localCommands: _localCommands, localCommandReason: _localCommandReason, deviceCommands: _deviceCommands, notifyUser, mcpServers, mcpKeepRunning, mcpOffHere, githubPullRequests, githubUserTokens, gitIdentity: _gitIdentity, gitIdentitySource: _gitIdentitySource, agentInteractions, codeReview, historyReplacement: _historyReplacement, historyDigest: _historyDigest, historyBatch: _historyBatch, turnEvents: _turnEvents, interactionResults: _interactionResults, liveWaiting: _liveWaiting, bootTimings: _bootTimings, environment, environmentReload, runtimeUpdate, pushSignals, ...legacy } = config;
      if (environment && !workerSupportsEnvironment(ws)) throw new Error("Cloud environment runtime support is required.");
      if (config.workspace.devFixture && !workerSupportsDevFixtureGit(ws)) throw new Error("Dev fixture Git runtime support is required.");
      const { setup, setupScript, baseCommit, github, behavior, repositories, repositoryNames, sourceExisting, ...workspaceConfig } =
        workerSupportsSetupNewerCode(ws) ? config.workspace : withoutNewerCodeSetup(config.workspace);
      const supports = { behavior: workerSupportsRepositoryBehavior(ws), reviewEffort: workerSupportsReviewEffort(ws),
        runActions: workerSupportsRepositoryRunActions(ws) };
      const primaryBehavior = workerBehavior(behavior, supports);
      if (setupScript !== undefined && !workerSupportsRepositorySetup(ws)) throw new Error("Repository setup runtime support is required.");
      const acceptPushSignals = workerSupportsPushSignals(ws) && config.promptOutbox === 1 && pushSignals === 1;
      send(ws, { ...legacy, workspace: { ...workspaceConfig,
        ...(primaryBehavior ? { behavior: primaryBehavior } : {}),
        ...(repositories ? { repositories: repositories.map(({ behavior: entryBehavior, ...entry }) => {
          const allowed = workerBehavior(entryBehavior, supports);
          return allowed ? { ...entry, behavior: allowed } : entry;
        }) } : {}),
        ...(workerSupportsRepositoryNames(ws) && repositoryNames ? { repositoryNames } : {}),
        ...(setupScript !== undefined ? { setupScript } : {}),
        ...(workerSupportsGithub(ws) && github ? { github } : {}),
        ...(workerSupportsSetup(ws) && setup !== undefined ? { setup } : {}),
        ...(workerSupportsCheckout(ws) && baseCommit !== undefined ? { baseCommit } : {}),
        // As on HTTP: an older worker starts from the branch itself rather than the default base.
        ...(sourceExisting ? workerSupportsCheckoutSource(ws) ? { sourceExisting } : { baseBranch: workspaceConfig.branch } : {}) },
        ...(apiConfiguration ? { api: apiConfiguration } : {}),
        ...(localCommands ? { localCommands: 1 } : {}),
        ...(localCommands && workerSupportsLocalCommandReason(ws) ? { localCommandReason: 1 } : {}),
        ...(localCommands && workerSupportsDeviceCommands(ws) && offers?.devices ? { deviceCommands: 1 } : {}),
        ...(localCommands && workerSupportsWorkspaceCommands(ws) && offers?.workspaces ? { workspaceCommands: 1 } : {}),
        ...(agentHandovers ? { agentHandovers: 1 } : {}),
        ...(workerSupportsNotifyUser(ws) && config.promptOutbox === 1 && notifyUser === 1 ? { notifyUser } : {}),
        ...(workerSupportsHistoryReplacement(ws) ? { historyReplacement: 1 } : {}),
        ...(workerSupportsHistoryReplacement(ws) && workerSupportsHistoryDigests(ws) ? { historyDigest: 1 } : {}),
        // history-batch-v1: offered on the dial like on HTTP, or each dial would switch batching off again.
        ...(workerSupportsHistoryBatch(ws) && this.deps.historyBatch ? { historyBatch: 1 } : {}),
        ...(workerSupportsInteractionResults(ws) ? { interactionResults: 1 } : {}),
        ...(workerSupportsHistoryBatch(ws) && workerSupportsTurnEvents(ws) && this.deps.historyBatch && this.deps.turnEvents ? { turnEvents: 1 } : {}),
        ...(workerSupportsLiveWaiting(ws) && this.deps.liveWaiting ? { liveWaiting: 1 } : {}),
        // Offered on the dial like on HTTP: each configuration the worker applies sets or clears its cadence.
        ...(workerSupportsHistoryCadence(ws) && this.deps.historyCadence ? { historyCadence: "turn-30s" as const } : {}),
        ...(workerSupportsHistoryBatch(ws) && this.deps.historyBatch && workerSupportsHistoryGzip(ws) && this.deps.historyGzip ? { historyGzip: 1 } : {}),
        ...(workerSupportsBootTimings(ws) ? { bootTimings: 1 } : {}),
        ...(workerSupportsCheckoutFailureCause(ws) ? { checkoutFailureCause: 1 } : {}),
        ...(workerSupportsCheckoutUpstream(ws) && this.deps.checkoutUpstream ? { checkoutUpstream: 1 } : {}),
        ...driveConfig(room.workspace, !!this.deps.driveEnabled && workerSupportsDrive(ws)),
        // Direct reads serve creator-only workspaces; an activated one keeps its PR reads on this route.
        ...(workerSupportsDirectGithub(ws) && this.deps.directGithub && config.actingUser !== 1 ? { directGithub: 1 } : {}),
        ...(workerSupportsMcp(ws) && mcpServers ? { mcpServers: workerRuntimeMcpServers(mcpServers,
          { toolPermissions: workerSupportsMcpToolPermissions(ws), memberToolRules: workerSupportsMcpMemberToolRules(ws), account: workerSupportsMcpToolAccount(ws) }) } : {}),
        ...(workerSupportsMcp(ws) && workerSupportsMcpKeepRunning(ws) && mcpServers && mcpKeepRunning?.length ? { mcpKeepRunning } : {}),
        // An older worker lists only the servers it runs.
        ...(workerSupportsMcp(ws) && workerSupportsMcpOffHere(ws) && mcpOffHere?.length ? { mcpOffHere } : {}),
        ...(workerSupportsAgentInteractions(ws) && agentInteractions === 1 ? { agentInteractions } : {}),
        ...(config.actingUser === 1 && workerSupportsCreatorLogins(ws) && agentLogins ? { agentLogins } : {}),
        ...(config.actingUser === 1 && workerSupportsCreatorModels(ws) && agentModels ? { agentModels } : {}),
        ...(environment ? { environment } : {}),
        ...(environmentReload === 1 && config.actingUser !== 1 && workerSupportsEnvironmentReload(ws) ? { environmentReload: 1 } : {}),
        ...(workerSupportsRuntimeUpdate(ws) && runtimeUpdate === 1 ? { runtimeUpdate } : {}),
        ...(acceptPushSignals ? { pushSignals: 1 } : {}),
        ...workerGitIdentity(config, workerSupportsGitIdentity(ws), workerSupportsCreatorCommitIdentity(ws)),
        ...(workerSupportsCodeReview(ws) && codeReview ? { codeReview } : {}),
        ...(workerSupportsGithubUserTokens(ws) && githubUserTokens === 1 ? { githubUserTokens } : {}),
        ...(workerSupportsGithub(ws) && githubPullRequests === 1 ? { githubPullRequests } : {}), loginRevision: revision }); room.loginRevision = revision; room.configAt = Date.now();
      room.runtimeUpdateHints = acceptPushSignals && workerSupportsRuntimeUpdate(ws) && runtimeUpdate === 1;
      if (room.runtimeUpdateHints) this.offerPush(room);
    } while (flight.requested);
    return true;
  }

  private async admitApp(workspaceId: string, request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const offered = String(request.headers["sec-websocket-protocol"] ?? "").split(",").map(value => value.trim());
    const ticket = offered.find(value => value.startsWith("ticket."))?.slice("ticket.".length) ?? "";
    if (!offered.includes(CLOUD_V2_BRIDGE_PROTOCOL) || !isCloudV2Token(ticket, "connect")) return reject(socket);
    let workspace: CloudV2Workspace | null = null, epoch: string | undefined, wake = false, sessionId: string | null = null, executionGrant: CloudV2AppGrant | undefined;
    try {
      const grant = await this.deps.store.consumeConnectTicket(ticket, workspaceId);
      if (grant && await this.deps.store.accessEpoch(workspaceId) === grant.accessEpoch) {
        if (grant.execution) {
          if (!this.deps.execution) return reject(socket);
          await this.deps.execution.clients.validateGrant(workspaceId, grant);
          workspace = (await this.deps.execution.workspace(workspaceId, grant.userId)).workspace;
          executionGrant = grant;
        } else workspace = await this.deps.store.get(workspaceId, grant.userId);
        epoch = grant.accessEpoch; wake = grant.wake; sessionId = grant.sessionId;
      }
    } catch { this.deps.logger?.warn("[cloud-v2] app admission failed"); }
    if (!workspace || this.closed) return reject(socket);
    const admitted = workspace;
    this.server.handleUpgrade(request, socket, head, ws => this.attachApp(admitted, epoch!, wake, sessionId, ws, executionGrant,
      offered.includes(CLOUD_CLIENT_ROLLOVER_PROTOCOL), new Set(String(request.headers["x-zeros-client-features"] ?? "").split(",").map(v => v.trim()))));
  }
  private attachApp(workspace: CloudV2Workspace, epoch: string, wake: boolean, sessionId: string | null, ws: WebSocket, grant?: CloudV2AppGrant, rollover = false, requested: ReadonlySet<string> = new Set()): void {
    const room = this.room(workspace, epoch);
    if (!room) { ws.close(1013, "workspace_verification_unavailable"); return; }
    if (grant?.execution) room.acting = true;
    const clientId = randomUUID(), openedAt = Date.now(); this.watch(ws);
    let inboundFrames = 0, inboundBytes = 0;
    let typing: { frame: TerminalWrite; bytes: number } | undefined;
    room.admitting.set(clientId, ws);
    let inbound = this.authorized(room, sessionId, true).then(async allowed => {
      if (allowed !== "allowed" || ws.readyState !== WebSocket.OPEN) {
        ws.close(allowed === "unavailable" ? 1013 : 4001, allowed === "unavailable" ? "github_unavailable" : "access_revoked"); return;
      }
      if (explicitWake(ws) && !acceptsWork(workspace)) {
        ws.close(4009, "workspace_not_running"); this.idle(room); return;
      }
      if (this.deps.runtimeAdmission) {
        const deadline = Date.now() + 120_000;
        // Each attempt locks the workspace row; back off while a runtime handoff holds admission.
        for (let wait = ADMISSION_RETRY_MIN_MS; !await this.deps.runtimeAdmission.admitClient(workspace.id, clientId);
          wait = Math.min(wait * 2, ADMISSION_RETRY_MAX_MS)) {
          if (room.revoked || this.closed || ws.readyState !== WebSocket.OPEN || Date.now() >= deadline) { ws.close(1013); return; }
          await (this.deps.admissionWait ?? ((ms, signal) => delay(ms, undefined, { signal })))(wait, room.abort.signal).catch(() => {});
        }
        const current = room.revoked || this.closed || ws.readyState !== WebSocket.OPEN ? "unavailable" : await this.authorized(room, sessionId, true);
        if (current !== "allowed") {
          await this.deps.runtimeAdmission.releaseClient(workspace.id, clientId);
          ws.close(current === "revoked" ? 4001 : 1013, current === "revoked" ? "access_revoked" : "workspace_verification_unavailable"); return;
        }
      }
      clearTimeout(room.idleTimer); delete room.idleTimer;
      if (room.worker && workspace.state !== "running") { room.worker.terminate(); room.worker = null; room.ready = false; }
      if (!room.worker) room.workspace = workspace;
      const client: RelayClient = { ws,
        sessionId,
        mcpFormFields: requested.has("mcp-form-fields-v1"),
        contextCompact: requested.has("context-compact-v1"),
        cutRevision: requested.has("cut-revision-v1"),
        attachmentResume: requested.has("attachment-resume-v1"),
        fileSizes: requested.has("file-sizes-v1"),
        interactionResults: requested.has("interaction-result-v1"),
        mergePreview: requested.has("merge-preview-v1"),
        setupRerun: requested.has("setup-rerun-v1"),
        ...(grant ? { grant } : {}),
        rollover: rollover && !!grant?.execution?.clientInstanceId, receipts: ws.protocol === CLOUD_PROMPT_RECEIPTS_PROTOCOL };
      room.clients.set(clientId, client);
      this.metrics.count(workspace.id, "attaches"); this.metrics.max(workspace.id, "clients", room.clients.size);
      if (grant?.execution) {
        await this.deps.execution!.clients.validateGrant(workspace.id, grant);
        if (room.revoked || room.clients.get(clientId) !== client || ws.readyState !== WebSocket.OPEN) return;
        this.armClientExpiry(room, clientId);
      }
      // Sent before the worker opens this client, so the stream is live before its ENGINE_READY baseline read.
      if (client.receipts && room.clients.get(clientId) === client) {
        client.receiptsAdmitted = true;
        send(ws, { type: "CLOUD_PROMPT_RECEIPTS", state: this.promptReceiptsHealthy ? "live" : "paused" });
      }
      // The window predates this session's expiry; the next app frame re-reads.
      this.forget(room);
      if (room.ready && room.worker) await this.openClient(room, room.worker, clientId);
      else {
        if (wake && !explicitWake(ws)) { room.wakeAllowed = true; this.wake(room); }
        if (wake) { (room.dialBypass ??= new Set()).add(clientId); if (room.holding) room.retryNow?.(); }
        this.connectBy(room, clientId, client);
        this.ensureConnected(room);
      }
    }).catch(() => this.closeApp(ws, 1013)).finally(() => { room.admitting.delete(clientId); this.idle(room); });
    ws.on("error", () => {}); // ws emits close after an error.
    ws.on("message", (data, binary) => {
      if (binary) { this.closeApp(ws, 4003, "invalid_frame"); return; }
      if (ws.readyState !== WebSocket.OPEN) return;
      const bytes = Array.isArray(data) ? data.reduce((sum, chunk) => sum + chunk.byteLength, 0) : data.byteLength;
      let frame: unknown = INVALID_FRAME;
      try { frame = parse(data); } catch { /* Refused in order by fromApp. */ }
      const write = terminalWrite(frame);
      // Terminal writes as sent, before coalescing, by who wrote them: a person, or the terminal itself answering a
      // query (inputSource "auto"). A write can be one key or a paste; bytes are UTF-8.
      // Units: terminal{User,Auto}Writes count writes as sent. Writes typed while one waits are coalesced into one
      // frame. A frame's final outcome is one of terminal{Acting,Legacy}Forwarded (handed to the worker socket),
      // terminalDropped (that socket's guard dropped it), terminalRefused (execution admission refused it) or
      // terminalRejected (a full queue closed the app socket instead). terminalQueued is an event, not an outcome:
      // a frame held while no worker is connected is counted again when its successor worker receives it. These
      // counters do not sum to the writes.
      if (write) {
        const by = write.inputSource === "auto" ? "Auto" : "User";
        this.metrics.count(room.workspace.id, `terminal${by}Writes`);
        this.metrics.count(room.workspace.id, `terminal${by}Bytes`, Buffer.byteLength(write.data));
      }
      // Each admitted write is a database transaction. Keystrokes typed while
      // one is in flight join the queued write for that terminal, so a burst
      // costs one admission instead of filling the frame bound.
      if (write && typing?.frame.sessionId === write.sessionId && typing.frame.inputSource === write.inputSource &&
          typing.bytes + bytes <= MAX_COALESCED_WRITE_BYTES && inboundBytes + bytes <= MAX_QUEUED_OUTPUT_BYTES) {
        typing.frame.data += write.data; typing.bytes += bytes; inboundBytes += bytes; return;
      }
      if (inboundFrames >= MAX_QUEUED_FRAMES || inboundBytes + bytes > MAX_QUEUED_OUTPUT_BYTES) {
        if (write) this.metrics.count(room.workspace.id, "terminalRejected");
        this.closeApp(ws, 1013, "relay_backpressure"); return;
      }
      inboundFrames++; inboundBytes += bytes;
      const queued = write ? { frame: write, bytes } : undefined;
      typing = queued;
      const arrived = this.clock();
      inbound = inbound.then(async () => {
        if (typing === queued) typing = undefined;
        if (ws.readyState !== WebSocket.OPEN) return;
        const started = this.clock();
        await this.fromApp(room, clientId, ws, frame);
        if ((frame as { type?: unknown } | null)?.type === "HEARTBEAT") return;
        // Queue wait is head-of-line blocking behind this client's earlier frames.
        this.metrics.count(room.workspace.id, "frames");
        this.metrics.max(room.workspace.id, "clients", room.clients.size);
        this.metrics.duration(room.workspace.id, "queueWait", started - arrived);
        this.metrics.duration(room.workspace.id, "frame", this.clock() - started);
        if (queued) this.metrics.duration(room.workspace.id, "terminalWait", started - arrived);
      }).catch(() => this.closeApp(ws, 1011, "relay_unavailable")).finally(() => { inboundFrames--; inboundBytes -= queued?.bytes ?? bytes; });
    });
    ws.on("close", (code, reason) => {
      // Why app bridges end (load and probe runs lose them mid-turn): closed reasons only, never free text.
      const text = reason.toString();
      this.deps.logger?.warn("[cloud-v2] client closed", { workspaceId: room.workspace.id.slice(0, 8), code,
        reason: /^[a-z_]{1,48}$/.test(text) ? text : text ? "other" : "", heartbeat: this.unanswered.has(ws),
        attached: room.clients.has(clientId), workerReady: room.ready, openMs: Date.now() - openedAt });
      this.metrics.count(room.workspace.id, "closes");
      this.detachApp(room, clientId);
    });
  }

  private unavailable(room: Room): string {
    return room.workspace.errorCode === LIVE_CONNECTION_UNAVAILABLE ? LIVE_CONNECTION_UNAVAILABLE : "workspace_starting";
  }
  /** At its own deadline an open ends as an exhausted connect ends it, unless it is the last open the connect waits for:
   * that one the connect itself closes, after recording its outcome. */
  private connectBy(room: Room, clientId: string, client: RelayClient): void {
    const window = this.deps.connectWindowMs ?? CONNECT_WINDOW_MS, until = Date.now() + window;
    clearTimeout(client.connectTimer); client.connectBy = until;
    client.connectTimer = setTimeout(() => {
      delete client.connectTimer;
      if (room.ready || !room.dialing || room.clients.get(clientId) !== client) return;
      if ((room.connectUntil ?? 0) > until || [...room.clients.values()].some(other => (other.connectBy ?? 0) > until))
        this.closeApp(client.ws, 1013, this.unavailable(room));
    }, window);
    client.connectTimer.unref();
  }
  private closeApp(ws: WebSocket, code: number, reason?: string): void {
    ws.close(code, reason);
  }
  private async openClient(room: Room, worker: WebSocket, clientId: string): Promise<boolean> {
    const client = room.clients.get(clientId);
    if (!client || client.ws.readyState !== WebSocket.OPEN || room.worker !== worker || room.revoked) return false;
    if (client.openedOn === worker) return true;
    if (client.opening) {
      await client.opening;
      return this.openClient(room, worker, clientId);
    }
    const opening = this.openOnWorker(room, worker, clientId, client);
    client.opening = opening;
    try { return await opening; }
    finally { delete client.opening; }
  }

  private async openOnWorker(room: Room, worker: WebSocket, clientId: string, client: RelayClient): Promise<boolean> {
    const features = {
      ...(client.mcpFormFields && workerSupportsMcpFormFields(worker) ? { mcpFormFields: true as const } : {}),
      ...(client.contextCompact && workerSupportsContextCompact(worker) ? { contextCompact: true as const } : {}),
      ...(client.cutRevision && workerSupportsCutRevision(worker) ? { cutRevision: true as const } : {}),
      ...(client.attachmentResume && workerSupportsAttachmentResume(worker) ? { attachmentResume: true as const } : {}),
      ...(client.fileSizes && workerSupportsFileSizes(worker) ? { fileSizes: true as const } : {}),
      ...(client.interactionResults && workerSupportsInteractionResults(worker) ? { interactionResults: true as const } : {}),
      ...(client.setupRerun && workerSupportsSetupRerun(worker) ? { setupRerun: true as const } : {}),
    };
    if (!room.acting) {
      if (!send(worker, { t: "open", clientId, ...features })) return false;
      client.openedOn = worker;
      return true;
    }
    try {
      if (!client.grant?.execution || !this.deps.execution || !workerSupportsActingUser(worker)) throw new HttpError(409, "actor_changed", "Client authority is no longer current");
      const revision = this.securityRevision;
      let until: number;
      if (client.contextId) {
        const { context, proof } = await this.deps.execution.clients.current(room.workspace.id, client.contextId);
        until = context.kind === "client" && !context.operation && !context.sync_device_id
          ? Math.min(context.expires_at.getTime(), context.client_token_expires_at?.getTime() ?? Infinity, proof.until) : 0;
      }
      else {
        const context = await this.deps.execution.clients.open(room.workspace.id, clientId, client.grant);
        if (room.clients.get(clientId) !== client || room.worker !== worker || room.revoked) {
          await this.deps.execution.clients.close(room.workspace.id, clientId); return false;
        }
        client.contextId = context.contextId;
        until = context.expiresAt;
      }
      if (room.clients.get(clientId) !== client || client.ws.readyState !== WebSocket.OPEN || room.worker !== worker || room.revoked) return false;
      if (!send(worker, { t: "open", clientId, ...features, userId: client.grant.userId, contextId: client.contextId })) return false;
      client.openedOn = worker;
      this.rememberRead(room, clientId, worker, { contextId: client.contextId, revision, until });
      if (client.rollover && !client.authSent) {
        send(client.ws, { type: "CLOUD_CONNECTION_AUTH", ...clientAuthenticationSchedule(client.grant.execution.tokenEnd) });
        client.authSent = true;
      }
      return true;
    } catch (error) { this.refuseExecutionClient(room, clientId, error); return false; }
  }

  private refuseExecutionClient(room: Room, clientId: string, error: unknown): void {
    const client = room.clients.get(clientId);
    if (!client) return;
    const revoked = error instanceof ExecutionContextRevoked || error instanceof HttpError && ["member_access_revoked", "session_revoked"].includes(error.code);
    this.detachApp(room, clientId);
    client.ws.close(revoked ? 4001 : 1013, revoked ? "access_revoked" : "workspace_verification_unavailable");
  }

  private armClientExpiry(room: Room, clientId: string): void {
    const client = room.clients.get(clientId), until = client?.grant?.execution?.tokenEnd;
    if (!client || until === undefined) return;
    clearTimeout(client.tokenTimer);
    client.tokenTimer = setTimeout(() => {
      if (room.clients.get(clientId) !== client || client.grant?.execution?.tokenEnd !== until) return;
      this.detachApp(room, clientId); client.ws.close(1013, "token_expired");
    }, Math.max(1, until - Date.now()));
    client.tokenTimer.unref();
  }

  private async rolloverClient(room: Room, clientId: string, frame: unknown): Promise<void> {
    const client = room.clients.get(clientId), parsed = CloudConnectionRenewSchema.safeParse(frame);
    if (!client?.rollover || !client.contextId || !client.grant?.execution || !this.deps.execution) return;
    if (!parsed.success) { this.closeApp(client.ws, 4003, "invalid_frame"); return; }
    const reply = (value: object) => {
      if (room.clients.get(clientId) === client && !room.revoked)
        send(client.ws, { type: "CLOUD_CONNECTION_RENEWED", requestId: parsed.data.id, ...value });
    };
    try {
      await this.deps.execution.clients.validateGrant(room.workspace.id, client.grant);
      const next = await this.deps.store.consumeConnectTicket(parsed.data.ticket, room.workspace.id);
      if (!next) { reply({ error: { code: "invalid_ticket" } }); return; }
      if (room.clients.get(clientId) !== client || room.revoked || client.ws.readyState !== WebSocket.OPEN) return;
      await this.deps.execution.clients.rollover(room.workspace.id, client.contextId, client.grant, next);
      if (room.clients.get(clientId) !== client || room.revoked || client.ws.readyState !== WebSocket.OPEN) return;
      client.grant = next;
      this.armClientExpiry(room, clientId);
      reply(clientAuthenticationSchedule(next.execution!.tokenEnd));
    } catch (error) {
      if (error instanceof ExecutionContextRevoked || error instanceof HttpError && ["member_access_revoked", "session_revoked"].includes(error.code)) {
        this.refuseExecutionClient(room, clientId, error); return;
      }
      const code = error instanceof HttpError && ["binding_changed", "token_not_advanced"].includes(error.code) ? error.code : "temporarily_unavailable";
      reply({ error: { code } });
    }
  }

  private detachApp(room: Room, clientId: string): void {
    room.admitting.delete(clientId);
    void this.deps.runtimeAdmission?.releaseClient(room.workspace.id, clientId).catch(() => {});
    const client = room.clients.get(clientId); clearTimeout(client?.tokenTimer); clearTimeout(client?.connectTimer); room.dialBypass?.delete(clientId);
    if (client?.grant?.execution) void this.deps.execution?.clients.close(room.workspace.id, clientId).catch(() => {});
    const attached = room.clients.delete(clientId); room.queued.delete(clientId); room.delivered.delete(clientId);
    if (attached && room.ready) send(room.worker, { t: "close", clientId });
    this.idle(room);
  }
  private closeExplicitClients(room: Room): void {
    // A live app socket must not conceal worker loss. New input acquires a
    // fresh HTTP wake; an old ticket or background frame cannot reverse Stop.
    for (const [id, { ws }] of room.clients) if (explicitWake(ws)) {
      this.detachApp(room, id);
      ws.close(4009, "workspace_not_running");
    }
  }
  private async fromApp(room: Room, clientId: string, ws: WebSocket, frame: unknown): Promise<void> {
    if (frame === INVALID_FRAME) { this.closeApp(ws, 4003, "invalid_frame"); return; }
    if ((frame as { type?: unknown } | null)?.type === "CLOUD_CONNECTION_RENEW") {
      await this.rolloverClient(room, clientId, frame); return;
    }
    // The worker ignores this empty transport frame too. It cannot release
    // data, wake a VM or turn socket keepalive into a database permission poll.
    if ((frame as { type?: unknown } | null)?.type === "HEARTBEAT") return;
    const request = frame as { type?: string; op?: string; id?: unknown } | null;
    const preview = request?.type === "WORKSPACE_REQUEST" && request.op === "git.mergePreview";
    const unknown = () => {
      if (typeof request?.id === "string" && request.id.length <= 256)
        send(ws, { type: "WORKSPACE_RESPONSE", source: "engine", id: randomUUID(), timestamp: Date.now(),
          requestId: request.id, op: request.op, result: { state: "unknown" } });
    };
    // A preview must never join the startup queue or grant permission to wake.
    if (preview && (!room.clients.get(clientId)?.mergePreview || !room.ready || !room.worker ||
        !workerSupportsMergePreview(room.worker))) return unknown();
    const kind = frameClass(frame);
    this.metrics.count(room.workspace.id, `app${kind}`);
    // A recent allowance covers the next app frames, so interactive requests
    // do not each wait on a database read. Revocation clears it immediately on
    // this replica; proof, context and token expiry bound a lost notice.
    if (room.ready && room.worker && room.clients.has(clientId) && this.fresh(room)) {
      await this.forward(room, room.worker, clientId, frame); return;
    }
    const waited = this.clock();
    const allowed = await this.authorized(room, null, false, kind);
    this.metrics.duration(room.workspace.id, "authority", this.clock() - waited);
    if (allowed !== "allowed" || !room.clients.has(clientId)) return;
    if (preview && (!room.ready || !room.worker || !workerSupportsMergePreview(room.worker))) return unknown();
    if (room.ready && room.worker) { await this.forward(room, room.worker, clientId, frame); return; }
    // Connection housekeeping is not explicit workspace activity. Bridge
    // payload validation still belongs to the worker when it is online.
    const type = (frame as { type?: unknown } | null)?.type;
    if (type === "HEARTBEAT" || type === "CONNECTED") return;
    const answer = await this.deps.answerOffline(room.workspace, frame).catch(() => null);
    if (await this.authorized(room, null, false, kind) !== "allowed" || !room.clients.has(clientId)) return;
    if (answer) { send(ws, answer); return; }
    if (room.ready && room.worker) { await this.forward(room, room.worker, clientId, frame); return; }
    // Once a machine is there, nobody may wait for this command any more.
    if (startsCommand(frame)) {
      const { id, sessionId } = frame;
      send(ws, { type: "PTY_EXIT", source: "engine", id: randomUUID(), timestamp: Date.now(), sessionId, requestId: id, exitCode: null, signal: null });
      return;
    }
    const queue = room.queued.get(clientId) ?? [];
    if (queue.length >= MAX_QUEUED_FRAMES) {
      if (terminalWrite(frame)) this.metrics.count(room.workspace.id, "terminalRejected");
      this.closeApp(ws, 1013, "workspace_starting"); return;
    }
    queue.push(frame); room.queued.set(clientId, queue);
    if (terminalWrite(frame)) this.metrics.count(room.workspace.id, "terminalQueued");
    if (!explicitWake(ws)) {
      room.wakeAllowed = true;
      this.wake(room);
    }
    this.ensureConnected(room);
  }
}
