import { clearWorkspaceAccessEnded, reportWorkspaceAccessEnded, workspaceAccessScope } from "../team-sharing-registry";
import { CLIENT_TOKEN_ROLLOVER_PROTOCOL, CloudConnectionAuthFrameSchema, CloudConnectionRenewedFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import { CLOUD_PROMPT_RECEIPTS_PROTOCOL, CloudPromptReceiptFrameSchema, CloudPromptReceiptStreamFrameSchema,
  type CloudPromptReceiptFrame, type CloudPromptReceiptStreamFrame } from "@zeros/protocol/cloud-v2-prompts";
import { cloudConnectBackoffKey, cloudConnectWaitMs, recordCloudConnectFailure, resetCloudConnectBackoff } from "./cloud-connect-backoff";
// Shared desktop/Linux transport. Environment ports carry no workspace authority.
import { restoreLocalOutput, type LocalToolFrame } from "../../../../shared/local-tool-output";
import type { BridgeMessage } from "./messages";
import { createMessageId } from "./messages";
import { BRIDGE_GREETING_VERSION } from "@zeros/protocol/version";
import { RuntimeConnectionTargetSchema, type CloudRuntimeConnectionTarget,
  type RuntimeConnectionTarget } from "@zeros/protocol/cloud-runtime-connection";
export type { CloudRuntimeConnectionTarget, RuntimeConnectionTarget };
import { CloudRuntimeAccessError } from "./cloud-runtime-access-error";
import {
  MAX_BRIDGE_FRAME_BYTES,
  safeParseBridgeMessage,
} from "@zeros/protocol/schemas";

/** "ended" only for a 404 or a 403 member_access_revoked of the workspace document; "unknown" for any failed read. */
export type CloudAccessConfirmer = (target: { organizationId: string; workspaceId: string }) => Promise<"ended" | "present" | "unknown">;
/** Renew only the current instance without waking it; send its newer bearer only in the RENEW frame. */
export type CloudConnectionTicketRenewer = (notExpiringBefore: number) => Promise<{ ticket: string; tokenExpiresAt: number | null }>;
type Rollover = {
  socket: RuntimeTransportSocket; epoch: number; expiresAt: number; retryUntil: number;
  /** The latest bearer expiry this socket presented: a lost ACK may have made it the server's current one. */
  presented: number; attempt: number; timer?: ReturnType<typeof setTimeout>; request?: string; stopped?: boolean;
};
const ROLLOVER_ACK_MS = 10_000, ROLLOVER_RETRY_MS = 2_000, ROLLOVER_RETRY_CAP_MS = 20_000;
const RECONNECT_LADDER = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Local startup reads must outlast a cold engine handshake and reconnect
 * backoff. Cloud connection admission shares its own deadline. */
const RECONNECT_GRACE_MS = 20_000;
const CLOUD_CONNECT_GRACE_MS = 120_000;

/** Bound disconnect memory while allowing a project switch's burst of chat mounts and registry reads. */
const MAX_QUEUED_REQUESTS = 256;

/** Validate the untrusted bridge frame; ignore unknown message types so rolling upgrades do not disconnect older renderers. */
export function parseInboundBridgeWebSocketFrame(
  raw: unknown,
): BridgeMessage | null {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_BRIDGE_FRAME_BYTES ||
    new TextEncoder().encode(raw).byteLength > MAX_BRIDGE_FRAME_BYTES
  ) {
    return null;
  }
  try {
    const message = safeParseBridgeMessage(JSON.parse(raw) as unknown);
    if (message?.source !== "engine") return null;
    if (message.type === "AGENT_SESSION_UPDATE" && "localToolCopies" in message &&
        (!Array.isArray(message.localToolCopies) || !restoreLocalOutput(message as LocalToolFrame))) return null;
    return message;
  } catch {
    return null;
  }
}

/** Cap remount traffic by type; keep newer requests so mounts converge on current session state. */
const PER_TYPE_QUEUE_CAP: Record<string, number> = {
  AGENT_LOAD_SESSION: 50,
  AGENT_LIST_SESSIONS: 50,
  // Each new session spawns a subprocess; cap bursts before they can overwhelm the host.
  AGENT_NEW_SESSION: 12,
  AGENT_LIST_AGENTS: 24,
};

export interface RuntimeClientEnvironment {
  readonly controlPlaneOrigin: string;
  readonly allowHttpLoopback: boolean;
  createWebSocket(url: string, protocols?: string[]): WebSocket;
  resolveEnginePort(): Promise<number>;
  resolveEngineToken(): Promise<string>;
  invalidateEnginePort(): void;
  invalidateEngineToken(): void;
  getAuthAccessToken(): string | null;
  logger: Pick<Console, "warn" | "error">;
}

/** Process-wide, so a replaced connection never reuses an earlier stream's number. */
let receiptStreamGenerations = 0;

export interface RuntimeTransportSocket {
  readonly readyState: number;
  /** The subprotocol the server selected in the handshake. */
  readonly protocol?: string;
  onopen: ((event: Event) => unknown) | null;
  onmessage: ((event: MessageEvent) => unknown) | null;
  onclose: ((event: CloseEvent) => unknown) | null;
  onerror: ((event: Event) => unknown) | null;
  send(text: string): void;
  close(code?: number, reason?: string): void;
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected";

const CLOUD_RPC_IN_FLIGHT = 16;
const CLOUD_CONTROL_REQUESTS = new Set(["AGENT_CANCEL", "AGENT_STOP_BACKGROUND_TASK", "AGENT_STEER",
  "AGENT_CLOSE_SESSION", "AGENT_PERMISSION_RESPONSE", "AGENT_QUESTION_RESPONSE"]);
const DIAGNOSTIC_REQUEST_TYPES = new Set(["WORKSPACE_REQUEST", "PTY_LIST", "PTY_CREATE", "PTY_WRITE", "PTY_KILL",
  "AGENT_LIST_AGENTS", "AGENT_INIT_AGENT", "AGENT_NEW_SESSION", "AGENT_LOAD_SESSION", "AGENT_PROMPT", ...CLOUD_CONTROL_REQUESTS]);
const DIAGNOSTIC_OPERATIONS = new Set(["workspace.list", "workspace.get", "workspace.lifecycleStatus",
  "chats.list", "chats.replaceAll", "messages.window", "messages.windowOlder", "messages.rowPart",
  "git.status", "git.diff", "git.log", "file.read", "file.list", "design.status"]);
type CloudDiagnosticEvent = "close" | "request_failed" | "reconnect" | "connect" | "ready" | "rejection";
/** Secret-free connection identity attached to cloud bridge diagnostics. */
type CloudDiagnosticScope = { organizationId: string; workspaceId: string; generation: number; authorityEpoch: number;
  engineInstanceId: string; connectionSequence: number; channel: string };
function requestDiagnostic(msg: Partial<BridgeMessage> & { type: string }) {
  const operation = "op" in msg ? msg.op : undefined;
  return { requestType: DIAGNOSTIC_REQUEST_TYPES.has(msg.type) ? msg.type : "other",
    operation: typeof operation === "string" && DIAGNOSTIC_OPERATIONS.has(operation) ? operation : "other" };
}
/** Close reasons the relay and this client send. A close reason is peer-supplied text, so any other value logs as "other". */
const DIAGNOSTIC_CLOSE_REASONS = new Set(["access_revoked", "activity_backpressure", "activity_unavailable", "config_unavailable",
  "execution_context_unavailable", "invalid_carrier", "invalid_frame", "relay_backpressure", "relay_restarting", "relay_unavailable",
  "token_expired", "worker_unavailable", "workspace_not_running", "workspace_verification_unavailable"]);
const HANDSHAKE_FAILED_CLOSE = "cloud handshake failed";
function closeReasonDiagnostic(reason: string | undefined): string {
  if (!reason) return "none";
  if (reason === HANDSHAKE_FAILED_CLOSE) return "handshake_failed";
  return DIAGNOSTIC_CLOSE_REASONS.has(reason) ? reason : "other";
}

/** Secret-free execution identity. Credentials, loopback ports, expiry, and
 * reconnect sequence are deliberately excluded from keyed renderer state. */
export type RuntimeExecutionIdentity =
  | { readonly kind: "local"; readonly sidecar: "active" }
  | {
      readonly kind: "cloud";
      readonly organizationId: string;
      readonly workspaceId: string;
      readonly generation: number;
      readonly authorityEpoch: number;
      readonly engineInstanceId: string;
    };

export function runtimeExecutionIdentity(
  target: RuntimeConnectionTarget,
): RuntimeExecutionIdentity {
  return target.kind === "local"
    ? { kind: "local", sidecar: "active" }
    : {
        kind: "cloud",
        organizationId: target.organizationId,
        workspaceId: target.workspaceId,
        generation: target.generation,
        authorityEpoch: target.authorityEpoch,
        engineInstanceId: target.engineInstanceId,
      };
}

export function runtimeExecutionKey(
  identity: RuntimeExecutionIdentity,
): string {
  return identity.kind === "local"
    ? "local:sidecar"
    : [
        "cloud",
        identity.organizationId,
        identity.workspaceId,
        identity.generation,
        identity.authorityEpoch,
        identity.engineInstanceId,
      ].join(":");
}

export interface ConnectionTargetExpiredEvent {
  readonly kind: "cloud";
  readonly expiresAt: number;
}

export type CloudRuntimeConnectionTargetRefresher = (
  target: CloudRuntimeConnectionTarget,
) => Promise<RuntimeConnectionTarget>;

export function parseRuntimeConnectionTarget(
  raw: unknown,
  now: number,
  _environment: Pick<RuntimeClientEnvironment, "controlPlaneOrigin" | "allowHttpLoopback">,
): RuntimeConnectionTarget {
  const parsed = RuntimeConnectionTargetSchema.safeParse(raw);
  if (!parsed.success) throw new Error("cloud runtime connection target is invalid");
  const target = parsed.data;
  if (target.kind === "local") return Object.freeze(target);
  if (!Number.isSafeInteger(now) || target.expiresAt - now < 5_000 || target.expiresAt - now > 16 * 60_000)
    throw new Error("cloud runtime connection target is invalid");
  return Object.freeze({ ...target, protocols: Object.freeze([...target.protocols]) as typeof target.protocols });
}


/** Keep reason open so an older renderer can receive an unfamiliar engine rejection. */
export interface ConnectionRejection {
  reason: string;
  message: string;
  code?: string;
}

/** A replacement can fix stale protocol or owner binding, but a refused client credential needs a new login or token. */
export function isRejectionRetryableAfterEngineRestart(
  reason: string | null | undefined,
): boolean {
  switch (reason) {
    case "protocol-too-old":
    case "protocol-too-new":
    case "auth-required":
    case "desktop-unbound":
      return true;
    default:
      return false;
  }
}

/** Use engine diagnostic text only for unknown reasons; known reasons get actionable copy. */
export function describeConnectionRejection(rejection: ConnectionRejection): {
  headline: string;
  description: string;
} {
  switch (rejection.reason) {
    case "protocol-too-old":
      return {
        headline: "Zeros needs an update to talk to this engine",
        description: "Install the latest Zeros update, then relaunch the app.",
      };
    case "protocol-too-new":
      return {
        headline: "The Zeros engine is out of date",
        description: "Restart Zeros so it can relaunch the engine.",
      };
    case "auth-invalid":
    case "auth-required":
      return {
        headline: "Sign in again to reconnect",
        description: "Your session expired or could not be verified.",
      };
    case "auth-wrong-account":
      return {
        headline: "This desktop belongs to a different account",
        description: "Sign in with the account that owns this Mac.",
      };
    case "desktop-unbound":
      return {
        headline: "Sign in to Zeros on your Mac",
        description:
          "The desktop has no signed-in owner yet — you'll reconnect automatically once it does.",
      };
    default:
      return {
        headline: "The engine refused the connection",
        description: rejection.message || "Restart Zeros to reconnect.",
      };
  }
}

interface PendingRequest {
  resolve: (msg: BridgeMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
  cancelTransport?: () => void;
  diagnostic: ReturnType<typeof requestDiagnostic>;
  scope?: CloudDiagnosticScope;
  startedAt: number;
}

interface QueuedRequest {
  msg: Partial<BridgeMessage> & { type: string };
  timeoutMs: number;
  resolve: (msg: BridgeMessage) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  /** This queue deadline is independent of the response budget, which starts on send. */
  deadline: number;
}

interface RequestOptions {
  /** 0 or a negative value disables the response timer. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

function normalizeRequestOptions(input: number | RequestOptions | undefined): {
  timeoutMs: number;
  signal?: AbortSignal;
} {
  if (typeof input === "number") return { timeoutMs: input };
  return {
    timeoutMs: input?.timeoutMs ?? 5000,
    signal: input?.signal,
  };
}

function makeRequestAbortError(type: string): Error & { code?: string } {
  const err = new Error(`Request aborted: ${type}`) as Error & {
    code?: string;
  };
  err.code = "REQUEST_ABORTED";
  return err;
}

function clearPendingRequest(pending: PendingRequest): void {
  if (pending.timer !== null) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  if (pending.signal && pending.onAbort) {
    pending.signal.removeEventListener("abort", pending.onAbort);
    pending.onAbort = undefined;
  }
  const cancelTransport = pending.cancelTransport;
  pending.cancelTransport = undefined;
  cancelTransport?.();
}

export class RuntimeClient {
  private readonly environment: RuntimeClientEnvironment;
  private ws: RuntimeTransportSocket | null = null;
  /** Track unopened sockets too; orphan connections would duplicate engine broadcasts. */
  private pendingWs: RuntimeTransportSocket | null = null;
  private handlers = new Map<string, Set<(msg: BridgeMessage) => void>>();
  private pendingRequests = new Map<string, PendingRequest>();
  private queuedRequests: QueuedRequest[] = [];
  private statusListeners = new Set<(status: ConnectionStatus) => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private _status: ConnectionStatus = "disconnected";
  private _disposed = false;
  // A terminal rejection suspends blind reconnects until the cause has been addressed.
  private _rejected = false;
  lastRejection: ConnectionRejection | null = null;
  private rejectionListeners = new Set<(r: ConnectionRejection) => void>();
  private connectionTarget: RuntimeConnectionTarget = { kind: "local" };
  private connectionTargetEpoch = 0;
  private expiredConnectionTargetEpoch = -1;
  private connectionTargetExpiryTimer: ReturnType<typeof setTimeout> | null =
    null;
  private connectionTargetExpiryListeners = new Set<
    (event: ConnectionTargetExpiredEvent) => void
  >();
  private executionIdentityListeners = new Set<
    (identity: RuntimeExecutionIdentity) => void
  >();
  private readonly refreshCloudConnectionTarget?: CloudRuntimeConnectionTargetRefresher;
  /** Confirm access_revoked with one exact workspace document read in the same account and organization. */
  private readonly confirmCloudAccessEnded?: CloudAccessConfirmer;
  private readonly renewCloudConnectionTicket?: CloudConnectionTicketRenewer;
  private rollover: Rollover | null = null;
  /** The relay's prompt receipt stream state, bound to the socket that carried it. */
  private receiptStream: { socket: RuntimeTransportSocket; live: boolean; generation: number } | null = null;
  private readonly promptReceiptListeners = new Set<(frame: CloudPromptReceiptFrame | CloudPromptReceiptStreamFrame) => void>();
  private cloudTargetNeedsRefresh = false;
  private cloudTargetRefreshPromise: Promise<boolean> | null = null;
  private cloudConnectDeadline: number | null = null;
  private cloudConnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly readyWaiters = new Set<(error?: Error) => void>();

  constructor(
    target: RuntimeConnectionTarget = { kind: "local" },
    options: {
      environment: RuntimeClientEnvironment;
      refreshCloudConnectionTarget?: CloudRuntimeConnectionTargetRefresher;
      confirmCloudAccessEnded?: CloudAccessConfirmer;
      renewCloudConnectionTicket?: CloudConnectionTicketRenewer;
    },
  ) {
    this.environment = options.environment;
    this.connectionTarget = parseRuntimeConnectionTarget(target, Date.now(), this.environment);
    this.refreshCloudConnectionTarget = options.refreshCloudConnectionTarget;
    this.confirmCloudAccessEnded = options.confirmCloudAccessEnded;
    this.renewCloudConnectionTicket = options.renewCloudConnectionTicket;
    this.armConnectionTargetExpiry();
  }

  get status(): ConnectionStatus {
    return this._status;
  }

  get executionIdentity(): RuntimeExecutionIdentity {
    return runtimeExecutionIdentity(this.connectionTarget);
  }

  /** Socket construction is not readiness. Startup reads wait outside the RPC
   * queue until the actor and exact boot handshake have both completed. */
  waitUntilReady(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    if (this._disposed) return Promise.reject(new Error("Client disposed"));
    if (options.signal?.aborted) return Promise.reject(makeRequestAbortError("runtime readiness"));
    if (this._rejected) return Promise.reject(new Error(this.lastRejection?.message || "Runtime connection rejected"));
    if (this._status === "connected" && this.isOpen()) return Promise.resolve();
    const identity = runtimeExecutionKey(this.executionIdentity);
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.readyWaiters.delete(finish);
        offStatus(); offRejection(); offIdentity();
        options.signal?.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      const check = () => {
        if (this._rejected) finish(new Error(this.lastRejection?.message || "Runtime connection rejected"));
        else if (this._status === "connected" && this.isOpen()) finish();
      };
      const abort = () => finish(makeRequestAbortError("runtime readiness"));
      const timer = setTimeout(() => finish(
        this.executionIdentity.kind === "local"
          ? new Error("The local engine is still reconnecting.")
          : new CloudRuntimeAccessError({ code: "cloud_actor_runtime_unavailable", status: 503 }),
      ), options.timeoutMs ?? (this.connectionTarget.kind === "cloud" ? this.cloudConnectWait() : 30_000));
      const offStatus = this.onStatusChange(check);
      const offRejection = this.onConnectionRejected(check);
      const offIdentity = this.onExecutionIdentityChange(next => {
        if (runtimeExecutionKey(next) !== identity) finish(new Error("Runtime execution identity changed while connecting"));
      });
      this.readyWaiters.add(finish);
      options.signal?.addEventListener("abort", abort, { once: true });
      check();
    });
  }

  private engineCapabilities = new Set<string>();
  private readyEngine?: { id: string | undefined; revision: number };
  get engineInstanceId(): string | undefined { return this.readyEngine?.id; }
  /** A cold read can precede the first handshake. Only a change between confirmed boots retires it. */
  get engineInstanceRevision(): number { return this.readyEngine?.revision ?? 0; }
  supportsEngineCapability(capability: string, _workspaceId?: string): boolean {
    return this._status === "connected" && this.isOpen() && this.engineCapabilities.has(capability);
  }

  /** Passive reads must not start admission or reconnect; check and send in one turn. */
  requestConnected<T extends BridgeMessage = BridgeMessage>(
    msg: Partial<BridgeMessage> & { type: string },
    timeoutOrOptions: number | RequestOptions = 5000,
  ): Promise<T> {
    const opts = normalizeRequestOptions(timeoutOrOptions);
    if (this._disposed || this._status !== "connected" || !this.isOpen())
      return Promise.reject(new Error("Cloud workspace is disconnected"));
    if (this.connectionTarget.kind === "cloud" &&
        (this.pendingRequests.size >= CLOUD_RPC_IN_FLIGHT || this.queuedRequests.length))
      return Promise.reject(new Error("Cloud workspace transport is busy"));
    return this.sendRequest<T>(msg, opts.timeoutMs, opts.signal);
  }

  private _engineConnected = false;
  private handshakeReady = false;
  private finishCloudHandshake: (() => void) | null = null;
  /** Wall-clock marks of the open socket, for the close diagnostic only. */
  private socketOpenedAt = 0;
  private lastInboundAt = 0;
  private readonly closedHere = new WeakSet<RuntimeTransportSocket>();
  private diagnostics = { at: 0, suppressed: 0, counts: { close: 0, request_failed: 0, reconnect: 0, connect: 0, ready: 0, rejection: 0 } };
  get extensionConnected(): boolean {
    return this._engineConnected;
  }

  async connect(): Promise<void> {
    if (this._disposed || (this.connectionTarget.kind === "cloud" && this._rejected)) return;
    if (this.ws?.readyState === 1) return;
    if (this.pendingWs) return;
    if (this.connectionTarget.kind === "cloud") this.cloudConnectWait();

    if (
      this.connectionTarget.kind === "cloud" &&
      this.connectionTarget.expiresAt <= Date.now()
    ) {
      this.cloudTargetNeedsRefresh = true;
    }
    if (
      this.connectionTarget.kind === "cloud" &&
      this.cloudTargetNeedsRefresh
    ) {
      const refreshed = await this.refreshCurrentCloudTarget();
      if (!refreshed) {
        this.setStatus(this._rejected ? "disconnected" : "connecting");
        this.scheduleReconnect();
        return;
      }
    }

    const targetEpoch = this.connectionTargetEpoch;
    let wsUrl = "";
    let protocols: string[] | undefined;
    if (this.connectionTarget.kind === "cloud") {
      const target = this.connectionTarget;
      if (target.expiresAt <= Date.now()) {
        this.expireConnectionTarget(this.connectionTargetEpoch);
        return;
      }
      // The one-use ticket is offered as a subprotocol, never in the URL.
      wsUrl = target.url;
      protocols = [...target.protocols, "zeros.cloud.v2.explicit-wake", CLOUD_PROMPT_RECEIPTS_PROTOCOL,
        ...(this.renewCloudConnectionTicket ? [CLIENT_TOKEN_ROLLOVER_PROTOCOL] : [])];
    } else {
      let port: number;
      let token: string;
      try {
        port = await this.environment.resolveEnginePort();
        token = await this.environment.resolveEngineToken();
      } catch {
        if (this._disposed) return;
        this.environment.invalidateEnginePort();
        this.setStatus("disconnected");
        this.scheduleReconnect();
        return;
      }
      // Present the per-launch token on the local upgrade. Omitted only when
      // the host couldn't provide one (a tokenless standalone engine).
      wsUrl = token
        ? `ws://localhost:${port}/ws?token=${encodeURIComponent(token)}`
        : `ws://localhost:${port}/ws`;
    }
    if (this._disposed || (this.connectionTarget.kind === "cloud" && this._rejected) || targetEpoch !== this.connectionTargetEpoch) return;
    // Another connect can win across the awaits; use a fresh socket check rather than the narrowed earlier state.
    if (this.socketIsOpen()) return;
    if (this.pendingWs) return;

    this.setStatus("connecting");
    this.cloudDiagnostic("connect", { attempt: this.reconnectAttempts });

    let ws: RuntimeTransportSocket;
    try {
      ws = this.environment.createWebSocket(wsUrl, protocols);
    } catch {
      this.setStatus(this.connectionTarget.kind === "cloud" ? "connecting" : "disconnected");
      this.scheduleReconnect();
      return;
    }
    this.pendingWs = ws;
    ws.onopen = () => {
      if (this._disposed || this.pendingWs !== ws || targetEpoch !== this.connectionTargetEpoch) {
        try {
          ws.close();
        } catch {
          /* already dead */
        }
        return;
      }
      this.pendingWs = null;
      this.ws = ws;
      this.socketOpenedAt = this.lastInboundAt = Date.now();
      // Once admitted, the live actor lease replaces the one-use ticket's admission deadline.
      if (this.connectionTarget.kind === "cloud" && this.connectionTargetExpiryTimer) {
        clearTimeout(this.connectionTargetExpiryTimer);
        this.connectionTargetExpiryTimer = null;
      }
      this.onTransportOpen();
    };

    ws.onmessage = (event) => {
      if (this._disposed || this.ws !== ws || targetEpoch !== this.connectionTargetEpoch) return;
      this.lastInboundAt = Date.now();
      if (this.handleRolloverFrame(ws, targetEpoch, event.data)) return;
      if (this.handlePromptReceiptFrame(ws, event.data)) return;
      const msg = parseInboundBridgeWebSocketFrame(event.data);
      if (msg) this.handleIncoming(msg);
    };

    ws.onclose = (event) => {
      // A late close from a losing socket must not clear the winning connection.
      if (this._disposed || targetEpoch !== this.connectionTargetEpoch) return;
      const wasPending = this.pendingWs === ws;
      if (wasPending) this.pendingWs = null;
      if (this.ws !== ws && !wasPending) return;
      // A browser socket never exposes pings or pongs, so the age of the last inbound frame stands in for pong age.
      const now = Date.now();
      this.cloudDiagnostic("close", { code: event?.code ?? null, stage: wasPending ? "upgrade" : this.handshakeReady ? "ready" : "handshake",
        reason: closeReasonDiagnostic(event?.reason), clean: event?.wasClean ? 1 : 0,
        closedBy: this.closedHere.has(ws) ? "client" : event?.code === 1006 ? "transport" : "peer",
        openMs: wasPending ? null : now - this.socketOpenedAt, quietMs: wasPending ? null : now - this.lastInboundAt });
      // A refused upgrade or relay 1013 grows the shared workspace backoff instead of reconnecting immediately.
      const failedConnect = this.connectionTarget.kind === "cloud" && (event?.code === 1013 || wasPending);
      if (failedConnect) recordCloudConnectFailure(this.cloudBackoffKey()!);
      const reconnectImmediately = this.connectionTarget.kind === "cloud" && this.handshakeReady && !failedConnect &&
        event?.code !== 1000 && event?.code !== 4001;
      if (this.ws === ws) { this.ws = null; this.cancelRollover(); }
      // Confirm access_revoked against the workspace document; other 4001 reasons use normal backoff on old and new relays.
      if (this.connectionTarget.kind === "cloud" && event?.code === 4001) {
        const target = this.connectionTarget;
        if (event.reason !== "access_revoked" || !this.confirmCloudAccessEnded) { this.afterDisconnect(false); return; }
        const scope = workspaceAccessScope();
        void this.confirmCloudAccessEnded({ organizationId: target.organizationId, workspaceId: target.workspaceId }).catch(() => "unknown" as const).then(verdict => {
          if (this._disposed || targetEpoch !== this.connectionTargetEpoch) return;
          if (verdict === "ended") {
            reportWorkspaceAccessEnded({ organizationId: target.organizationId, workspaceId: target.workspaceId }, scope);
            this.rejectCloudConnection(new CloudRuntimeAccessError({ code: "cloud_workspace_access_revoked", status: 403 }));
          }
          this.afterDisconnect(false);
        });
        return;
      }
      if (this.connectionTarget.kind === "cloud" && [4003, 4009].includes(event?.code)) {
        this.rejectCloudConnection(new CloudRuntimeAccessError(event.code === 4009
          ? { code: "cloud_workspace_not_running", status: 409 } : { code: "invalid_input", status: 403 }));
      }
      this.afterDisconnect(reconnectImmediately);
    };

    ws.onerror = () => {
    };
  }

  /** False when this fire-and-forget message never reached an open socket. */
  send(msg: Partial<BridgeMessage> & { type: string }): boolean | void {
    if (!this.isOpen()) return false;

    const envelope = {
      id: createMessageId(),
      source: "browser",
      timestamp: Date.now(),
      ...msg,
    };
    return this.rawSend(envelope);
  }

  /** Only the Local bridge can revoke relay-device authority on sign-out; the next Local sign-in reseeds the owner. */
  signalOwnerSignedOut(): void {
    this.send({ type: "OWNER_SIGNED_OUT" });
  }

  /** Switch this stable bridge client between its local sidecar and a freshly
   * minted cloud descriptor. The descriptor remains memory-only. */
  async setConnectionTarget(target: RuntimeConnectionTarget): Promise<void> {
    const previousKey = runtimeExecutionKey(this.executionIdentity);
    this.connectionTarget = parseRuntimeConnectionTarget(target, Date.now(), this.environment);
    this.clearCloudConnectWait();
    this.cloudTargetNeedsRefresh = false;
    this.armConnectionTargetExpiry();
    this._rejected = false;
    this.lastRejection = null;
    // Retire old slots and queued RPCs synchronously before identity listeners
    // can start reads against the replacement target.
    const connecting = this.forceReconnect({ refreshCloudTarget: false });
    if (runtimeExecutionKey(this.executionIdentity) !== previousKey) {
      this.notifyExecutionIdentityChanged();
    }
    await connecting;
  }

  onExecutionIdentityChange(
    listener: (identity: RuntimeExecutionIdentity) => void,
  ): () => void {
    this.executionIdentityListeners.add(listener);
    return () => this.executionIdentityListeners.delete(listener);
  }

  private notifyExecutionIdentityChanged(): void {
    const identity = this.executionIdentity;
    for (const listener of this.executionIdentityListeners) {
      try {
        listener(identity);
      } catch (error) {
        this.environment.logger.error(
          "[Zeros] runtime execution identity listener failed:",
          error,
        );
      }
    }
  }

  /** Emit one secret-free expiry event per descriptor so its coordinator can replace it without a stale reconnect. */
  onConnectionTargetExpired(
    listener: (event: ConnectionTargetExpiredEvent) => void,
  ): () => void {
    this.connectionTargetExpiryListeners.add(listener);
    return () => {
      this.connectionTargetExpiryListeners.delete(listener);
    };
  }

  /** Unsent requests wait through a bounded reconnect so a runtime replacement
   * does not fail foreground work before the new transport is ready. */
  request<T extends BridgeMessage = BridgeMessage>(
    msg: Partial<BridgeMessage> & { type: string },
    timeoutOrOptions: number | RequestOptions = 5000,
  ): Promise<T> {
    const opts = normalizeRequestOptions(timeoutOrOptions);
    if (this.connectionTarget.kind === "cloud" && this._rejected)
      return Promise.reject(new Error(this.lastRejection?.message || "Runtime connection rejected"));
    if (this.isOpen() && (this.connectionTarget.kind === "local" || CLOUD_CONTROL_REQUESTS.has(msg.type) ||
        (this.pendingRequests.size < CLOUD_RPC_IN_FLIGHT && !this.queuedRequests.length))) {
      return this.sendRequest<T>(msg, opts.timeoutMs, opts.signal);
    }
    if (opts.signal?.aborted) {
      return Promise.reject(makeRequestAbortError(msg.type));
    }


    this.dedupSupersededInQueue(msg);

    // Drop the oldest of an overloaded type before it consumes the global queue.
    const typeCap = PER_TYPE_QUEUE_CAP[msg.type];
    if (typeCap !== undefined) {
      const sameType = this.queuedRequests.filter(
        (q) => q.msg.type === msg.type,
      );
      if (sameType.length >= typeCap) {
        const oldest = sameType[0];
        oldest.reject(new Error(`Queued ${msg.type} dropped (per-type cap)`));
        const idx = this.queuedRequests.indexOf(oldest);
        if (idx >= 0) this.queuedRequests.splice(idx, 1);
      }
    }

    if (this.queuedRequests.length >= MAX_QUEUED_REQUESTS) {
      this.cloudDiagnostic("request_failed", { ...requestDiagnostic(msg), class: "queue_full" });
      return Promise.reject(
        new Error(`Request timeout: ${msg.type} (queue full)`),
      );
    }
    return new Promise<T>((resolve, reject) => {
      const q: QueuedRequest = {
        msg,
        timeoutMs: opts.timeoutMs,
        resolve: (m) => {
          cleanup();
          resolve(m as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        signal: opts.signal,
        deadline: Date.now() + (this.connectionTarget.kind === "cloud" && !this.isOpen() ? this.cloudConnectWait() : RECONNECT_GRACE_MS),
      };
      function cleanup() {
        if (q.signal && q.onAbort) {
          q.signal.removeEventListener("abort", q.onAbort);
          q.onAbort = undefined;
        }
      }
      if (opts.signal) {
        if (opts.signal.aborted) {
          reject(makeRequestAbortError(msg.type));
          return;
        }
        q.onAbort = () => {
          const idx = this.queuedRequests.indexOf(q);
          if (idx >= 0) this.queuedRequests.splice(idx, 1);
          q.reject(makeRequestAbortError(msg.type));
        };
        opts.signal.addEventListener("abort", q.onAbort, { once: true });
      }
      this.queuedRequests.push(q);
      if (!this.reconnectTimer && !this._disposed) {
        void this.connect();
      }
    });
  }

  /** Reject superseded copies explicitly so callers can distinguish a newer intent from a dropped request. */
  private dedupSupersededInQueue(
    incoming: Partial<BridgeMessage> & { type: string },
  ): void {
    const inSession = (incoming as Record<string, unknown>).sessionId as
      | string
      | undefined;
    const inChat = (incoming as Record<string, unknown>).chatId as
      | string
      | undefined;
    // Only dedup when there's *some* identity key — a bare type match
    // would over-collapse legitimate distinct calls.
    if (!inSession && !inChat) return;
    const before = this.queuedRequests.length;
    this.queuedRequests = this.queuedRequests.filter((q) => {
      if (q.msg.type !== incoming.type) return true;
      const qSession = (q.msg as Record<string, unknown>).sessionId as
        | string
        | undefined;
      const qChat = (q.msg as Record<string, unknown>).chatId as
        | string
        | undefined;
      const sameKey =
        (inSession && qSession === inSession) || (inChat && qChat === inChat);
      if (!sameKey) return true;
      q.reject(new Error(`${q.msg.type} superseded by newer queued copy`));
      return false;
    });
    void before; // helper for future logging if we need to see hit-rate
  }

  on(type: string, handler: (msg: BridgeMessage) => void): () => void {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }
    this.handlers.get(type)!.add(handler);
    return () => {
      this.handlers.get(type)?.delete(handler);
    };
  }

  onStatusChange(cb: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  /** Preserve the client object across a swap, but invalidate both the cached port and bearer and reject its queued and in-flight RPCs. */
  async forceReconnect(
    options: { refreshCloudTarget?: boolean } = {},
  ): Promise<void> {
    if (this._disposed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    if (
      this.connectionTarget.kind === "cloud" &&
      options.refreshCloudTarget !== false
    ) {
      this.cloudTargetNeedsRefresh = true;
    }
    // Request IDs belong to the retired engine; ENGINE_SWAPPING keeps this distinct from a terminal agent failure.
    const makeSwapError = (): Error & { code?: string } => {
      const e = new Error("Engine swapping — request aborted") as Error & {
        code?: string;
      };
      e.code = "ENGINE_SWAPPING";
      return e;
    };
    for (const [, pending] of this.pendingRequests) {
      clearPendingRequest(pending);
      pending.reject(makeSwapError());
    }
    this.pendingRequests.clear();
    for (const q of this.queuedRequests) {
      q.reject(makeSwapError());
    }
    this.queuedRequests = [];
    // Do not rely on close events to publish disconnection; a socket may never emit one.
    const retiredSocket = this.ws, retiredPending = this.pendingWs;
    this.ws = null;
    this.pendingWs = null;
    try { retiredSocket?.close(); } catch { /* already dead */ }
    try { retiredPending?.close(); } catch { /* already dead */ }
    this._engineConnected = false;
    this.handshakeReady = false;
    this.setStatus("disconnected");
    this.environment.invalidateEnginePort();
    this.environment.invalidateEngineToken();
    // An explicit handoff dials immediately rather than waiting on the background ladder.
    await this.connect();
  }

  dispose(): void {
    this._disposed = true;
    this.cancelRollover();
    this.clearCloudConnectWait();
    for (const finish of this.readyWaiters) finish(new Error("Client disposed"));
    if (this.connectionTargetExpiryTimer) {
      clearTimeout(this.connectionTargetExpiryTimer);
      this.connectionTargetExpiryTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, pending] of this.pendingRequests) {
      clearPendingRequest(pending);
      pending.reject(new Error("Client disposed"));
    }
    this.pendingRequests.clear();
    for (const q of this.queuedRequests) {
      q.reject(new Error("Client disposed"));
    }
    this.queuedRequests = [];
    this.handlers.clear();
    this.statusListeners.clear();
    this.connectionTargetExpiryListeners.clear();
    this.executionIdentityListeners.clear();
    // Retire unopened sockets so they cannot survive disposal as orphan engine connections.
    try {
      this.ws?.close();
    } catch {
      /* already dead */
    }
    try {
      this.pendingWs?.close();
    } catch {
      /* already dead */
    }
    this.ws = null;
    this.pendingWs = null;
  }

  private diagnosticScope(): CloudDiagnosticScope | undefined {
    const target = this.connectionTarget;
    return target.kind === "cloud" ? { organizationId: target.organizationId, workspaceId: target.workspaceId,
      generation: target.generation, authorityEpoch: target.authorityEpoch, engineInstanceId: target.engineInstanceId,
      connectionSequence: target.connectionSequence, channel: target.channel } : undefined;
  }
  private readySocket?: unknown;
  private cloudDiagnostic(event: CloudDiagnosticEvent, data: Record<string, string | number | null | undefined>,
    scope = this.diagnosticScope()): void {
    if (!scope) return;
    const now = performance.now();
    if (now - this.diagnostics.at >= 60_000) {
      this.diagnostics.at = now;
      for (const key of Object.keys(this.diagnostics.counts) as CloudDiagnosticEvent[]) this.diagnostics.counts[key] = 0;
    }
    if (this.diagnostics.counts[event]++ >= 8) { this.diagnostics.suppressed++; return; }
    this.environment.logger.warn("[Zeros cloud bridge] " + JSON.stringify({ event, ...scope, ...data, suppressed: this.diagnostics.suppressed }));
    this.diagnostics.suppressed = 0;
  }

  /** True when the current socket has finished its WebSocket open, before
   *  the engine handshake. */
  private socketIsOpen(): boolean {
    return this.ws?.readyState === 1;
  }

  private isOpen(): boolean {
    return this.ws?.readyState === 1 && this.handshakeReady;
  }

  private rawSend(envelope: Record<string, unknown>): boolean {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(JSON.stringify(envelope));
    return true;
  }

  private onTransportOpen(): void {
    this.handshakeReady = false;
    this.finishCloudHandshake = null;
    this._rejected = false;
    this.lastRejection = null;

    // Only Local CONNECTED seeds the owner with the account bearer; the admitted cloud worker never receives it.
    const authToken =
      this.connectionTarget.kind === "local" ? this.environment.getAuthAccessToken() : "";
    this.rawSend({
      id: createMessageId(), timestamp: Date.now(),
      type: "CONNECTED",
      source: "browser",
      capabilities: ["element-select"],
      protocolVersion: BRIDGE_GREETING_VERSION,
      ...(authToken ? { authToken } : {}),
    });

    const socket = this.ws;
    let actorConfirmed = false;
    const ready = () => {
      if (!actorConfirmed) return;
      if (this._disposed || this.ws !== socket || socket?.readyState !== 1 || this._rejected) return;
      if (this.cloudConnectDeadline !== null && Date.now() >= this.cloudConnectDeadline) {
        this.rejectCloudConnection(new CloudRuntimeAccessError({ code: "cloud_actor_runtime_unavailable", status: 503 }));
        return;
      }
      this.clearCloudConnectWait();
      this.handshakeReady = true;
      this._engineConnected = true;
      if (this.connectionTarget.kind === "cloud") {
        clearWorkspaceAccessEnded({ organizationId: this.connectionTarget.organizationId, workspaceId: this.connectionTarget.workspaceId });
        resetCloudConnectBackoff(this.cloudBackoffKey()!);
      }
      this.reconnectAttempts = 0;
      // A worker may re-send ENGINE_READY on the same socket (a re-applied configuration); that is not a reconnect.
      const repeat = this.readySocket === socket;
      this.readySocket = socket;
      this.cloudDiagnostic("ready", repeat ? { repeat: 1 } : {});
      // Make room for synchronous status-listener RPCs even when the
      // disconnect queue was full. The concurrency bound still applies.
      if (this.connectionTarget.kind === "cloud") this.flushQueue();
      this.setStatus("connected");
      this.flushQueue();
    };
    if (this.connectionTarget.kind === "local") { actorConfirmed = true; ready(); return; }
    this.finishCloudHandshake = ready;

    // ENGINE_READY can precede CONNECTED authentication; hold reconnect bursts until a workspace.list reply confirms the handshake.
    void this.sendRequest({ type: "WORKSPACE_REQUEST", op: "workspace.list", params: {} }, Math.max(1, this.cloudConnectWait()))
      .then(response => {
        if (response.type !== "WORKSPACE_RESPONSE") throw new Error("Cloud handshake read failed");
        actorConfirmed = true;
        ready();
      }).catch(() => {
        if (this.ws !== socket || !socket) return;
        this.closedHere.add(socket);
        socket.close(1000, HANDSHAKE_FAILED_CLOSE);
      });
  }

  private handleIncoming(msg: BridgeMessage): void {
    if (msg.type === "ENGINE_READY") {
      const wire = msg as unknown as { capabilities?: unknown; instanceId?: unknown };
      this.engineCapabilities = new Set(Array.isArray(wire.capabilities) && wire.capabilities.length <= 64
        ? wire.capabilities.filter((value): value is string => typeof value === "string" && value.length <= 128) : []);
      const id = typeof wire.instanceId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(wire.instanceId) ? wire.instanceId : undefined;
      if (!this.readyEngine) this.readyEngine = { id, revision: 0 };
      else if (this.readyEngine.id !== id) this.readyEngine = { id, revision: this.readyEngine.revision + 1 };
      this.finishCloudHandshake?.();
    }
    if (msg.type === "ENGINE_READY" && (this.connectionTarget.kind === "local" || this.handshakeReady)) {
      this._engineConnected = true;
    }

    // Surface terminal refusals and stop blind retry until recovery can change the outcome.
    if (msg.type === "CONNECTION_REJECTED") {
      const m = msg as { reason?: string; message?: string };
      this._rejected = true;
        this.lastRejection = {
        reason: m.reason ?? "unknown",
        message: m.message ?? "",
      };
      this.cloudDiagnostic("rejection", { class: ["auth-required", "auth-invalid", "auth-wrong-account", "desktop-unbound",
        "protocol-too-old", "protocol-too-new"].includes(m.reason ?? "") ? m.reason : "other" });
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.connectionTarget.kind === "cloud") this.retireCloudConnection(new Error(this.lastRejection.message));
      this.setStatus("disconnected");
      for (const cb of this.rejectionListeners) cb(this.lastRejection);
      return;
    }

    const requestId =
      "requestId" in msg
        ? (msg as { requestId?: string }).requestId
        : undefined;
    if (requestId && this.pendingRequests.has(requestId)) {
      const pending = this.pendingRequests.get(requestId)!;
      clearPendingRequest(pending);
      this.pendingRequests.delete(requestId);
      queueMicrotask(() => this.flushQueue());
      // Non-workspace RPCs have different success envelopes. A transport
      // failure must reach their caller without becoming an agent event.
      if (msg.type === "AGENT_ERROR" && msg.code === "RESPONSE_TOO_LARGE") {
        pending.reject(new Error(msg.message));
        return;
      }
      // Resolve correlated errors intact so workspace and agent callers can read structured failure data.
      pending.resolve(msg);
    }

    const listeners = this.handlers.get(msg.type);
    if (listeners) {
      for (const handler of listeners) handler(msg);
    }
  }

  /** Disconnect handling runs only after its caller clears the transport slot. */
  private afterDisconnect(reconnectImmediately = false): void {
    this.handshakeReady = false;
    if (this.connectionTarget.kind === "cloud" && !this._rejected) this.cloudConnectWait();
    this.setStatus(this.connectionTarget.kind === "cloud" && !this._rejected ? "connecting" : "disconnected");
    this._engineConnected = false;
    const now = Date.now();
    this.rejectInFlightSoftFail();
    if (this.connectionTarget.kind === "cloud") {
      this.cloudTargetNeedsRefresh = true;
    }
    this.scheduleReconnect(reconnectImmediately);
    this.expireQueue(now);
  }

  private sendRequest<T extends BridgeMessage>(
    msg: Partial<BridgeMessage> & { type: string },
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(makeRequestAbortError(msg.type));
    }
    return new Promise<T>((resolve, reject) => {
      const id = createMessageId();
      const pending: PendingRequest = {
        resolve: resolve as (msg: BridgeMessage) => void,
        reject,
        timer: null,
        signal,
        diagnostic: requestDiagnostic(msg), scope: this.diagnosticScope(), startedAt: performance.now(),
      };
      const rejectPending = (err: Error) => {
        clearPendingRequest(pending);
        this.pendingRequests.delete(id);
        queueMicrotask(() => this.flushQueue());
        reject(err);
      };

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.cloudDiagnostic("request_failed", { ...pending.diagnostic, class: "timeout",
            elapsedMs: Math.round(performance.now() - pending.startedAt) }, pending.scope);
          rejectPending(new Error(`Request timeout: ${msg.type}`));
        }, timeoutMs);
      }
      if (signal) {
        pending.onAbort = () => {
          rejectPending(makeRequestAbortError(msg.type));
        };
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }

      this.pendingRequests.set(id, pending);
      this.rawSend({ source: "browser", timestamp: Date.now(), ...msg, id });
    });
  }

  private flushQueue(): void {
    if (!this.isOpen() || !this.queuedRequests.length) return;
    const now = Date.now();
    const pending = this.queuedRequests;
    this.queuedRequests = [];
    for (const q of pending) {
      if (q.deadline <= now) {
        this.cloudDiagnostic("request_failed", { ...requestDiagnostic(q.msg), class: "queue_expired" });
        q.reject(new Error(`Request timeout: ${q.msg.type} (reconnecting)`));
        continue;
      }
      if (this.connectionTarget.kind === "cloud" && this.pendingRequests.size >= CLOUD_RPC_IN_FLIGHT &&
          !CLOUD_CONTROL_REQUESTS.has(q.msg.type)) {
        this.queuedRequests.push(q);
        continue;
      }
      if (q.signal && q.onAbort) {
        q.signal.removeEventListener("abort", q.onAbort);
        q.onAbort = undefined;
      }
      this.sendRequest(q.msg, q.timeoutMs, q.signal)
        .then(q.resolve)
        .catch(q.reject);
    }
  }

  private expireQueue(now: number): void {
    if (!this.queuedRequests.length) return;
    const keep: QueuedRequest[] = [];
    for (const q of this.queuedRequests) {
      if (q.deadline <= now) {
        this.cloudDiagnostic("request_failed", { ...requestDiagnostic(q.msg), class: "queue_expired" });
        q.reject(new Error(`Request timeout: ${q.msg.type} (reconnecting)`));
      } else {
        keep.push(q);
      }
    }
    this.queuedRequests = keep;
  }

  private rejectInFlightSoftFail(): void {
    // Never replay an already-sent request here; its owner must decide whether the operation is safe to retry.
    for (const [id, pending] of this.pendingRequests) {
      this.cloudDiagnostic("request_failed", { ...pending.diagnostic, class: "disconnected",
        elapsedMs: Math.round(performance.now() - pending.startedAt) }, pending.scope);
      clearPendingRequest(pending);
      pending.reject(new Error("Request timeout: engine disconnected"));
      this.pendingRequests.delete(id);
    }
  }

  private setStatus(status: ConnectionStatus) {
    this._status = status;
    if (status === "disconnected") this.engineCapabilities.clear();
    for (const cb of this.statusListeners) cb(status);
  }

  onConnectionRejected(cb: (r: ConnectionRejection) => void): () => void {
    this.rejectionListeners.add(cb);
    // Replay to the provider even if it subscribes after a startup rejection.
    if (this.lastRejection) cb(this.lastRejection);
    return () => {
      this.rejectionListeners.delete(cb);
    };
  }

  /** A caller driving forceReconnect must clear without dialing, so it cannot race the cached-port invalidation. */
  clearRejection(opts: { reconnect?: boolean } = {}): void {
    if (!this._rejected) return;
    this._rejected = false;
    this.lastRejection = null;
    this.reconnectAttempts = 0;
    if (opts.reconnect === false) return;
    void this.connect().catch(() => {
      /* scheduleReconnect handles retries */
    });
  }

  private scheduleReconnect(immediate = false) {
    if (this._disposed) return;
    if (
      this.connectionTarget.kind === "cloud" &&
      this.connectionTarget.expiresAt <= Date.now() &&
      !this.cloudTargetNeedsRefresh
    ) {
      this.expireConnectionTarget(this.connectionTargetEpoch);
      return;
    }
    if (
      this.connectionTarget.kind === "cloud" &&
      this.cloudTargetNeedsRefresh &&
      !this.refreshCloudConnectionTarget
    ) {
      return;
    }
    if (this._rejected) return;
    if (this.reconnectTimer) return;
    // Only a healthy cloud drop gets a next-tick retry; failed handshakes wait the longer of the ladder and shared workspace backoff.
    const delay = immediate ? 0 : Math.max(
      RECONNECT_LADDER[
        Math.min(this.reconnectAttempts, RECONNECT_LADDER.length - 1)
      ],
      this.connectionTarget.kind === "cloud" ? cloudConnectWaitMs(this.cloudBackoffKey()!) : 0,
    );
    if (!immediate) this.reconnectAttempts += 1;
    this.cloudDiagnostic("reconnect", { attempt: this.reconnectAttempts, delayMs: delay });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err) => {
        if (this.connectionTarget.kind === "cloud") this.cloudDiagnostic("connect", { class: "failed" });
        else this.environment.logger.warn("[Zeros] reconnect failed:", err);
      });
    }, delay);
  }

  private armConnectionTargetExpiry(): void {
    this.connectionTargetEpoch += 1;
    this.expiredConnectionTargetEpoch = -1;
    if (this.connectionTargetExpiryTimer) {
      clearTimeout(this.connectionTargetExpiryTimer);
      this.connectionTargetExpiryTimer = null;
    }
    if (this.connectionTarget.kind !== "cloud") return;
    const epoch = this.connectionTargetEpoch;
    const delay = Math.max(0, this.connectionTarget.expiresAt - Date.now());
    this.connectionTargetExpiryTimer = setTimeout(
      () => this.expireConnectionTarget(epoch),
      delay,
    );
  }

  private expireConnectionTarget(epoch: number): void {
    if (
      this._disposed ||
      epoch !== this.connectionTargetEpoch ||
      this.expiredConnectionTargetEpoch === epoch ||
      this.connectionTarget.kind !== "cloud" ||
      this.connectionTarget.expiresAt > Date.now()
    ) {
      return;
    }
    this.expiredConnectionTargetEpoch = epoch;
    if (this.connectionTargetExpiryTimer) {
      clearTimeout(this.connectionTargetExpiryTimer);
      this.connectionTargetExpiryTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const activeSocket = this.ws;
    const pendingSocket = this.pendingWs;
    this.ws = null;
    this.pendingWs = null;
    try {
      activeSocket?.close();
    } catch {
      /* already dead */
    }
    try {
      pendingSocket?.close();
    } catch {
      /* already dead */
    }
    this.rejectInFlightSoftFail();
    this.cloudTargetNeedsRefresh = true;
    this._engineConnected = false;
    this.setStatus(this.refreshCloudConnectionTarget && !this._rejected ? "connecting" : "disconnected");
    const event: ConnectionTargetExpiredEvent = {
      kind: "cloud",
      expiresAt: this.connectionTarget.expiresAt,
    };
    for (const listener of this.connectionTargetExpiryListeners) {
      try {
        listener(event);
      } catch (error) {
        this.environment.logger.error(
          "[Zeros] cloud connection expiry listener failed:",
          error,
        );
      }
    }
    this.scheduleReconnect();
  }

  /** The live receipt stream on this connection's own socket: a number unique across every connection and every
   * live/resync/paused frame, so a proof read on one stream never certifies another. */
  get promptReceiptStream(): number | undefined {
    return this.promptReceiptsLive ? this.receiptStream!.generation : undefined;
  }

  /** Whether the relay currently pushes prompt receipt status on this connection's own socket. */
  get promptReceiptsLive(): boolean {
    return this.status === "connected" && !!this.ws && this.receiptStream?.socket === this.ws && this.receiptStream.live;
  }

  onPromptReceipts(listener: (frame: CloudPromptReceiptFrame | CloudPromptReceiptStreamFrame) => void): () => void {
    this.promptReceiptListeners.add(listener);
    return () => { this.promptReceiptListeners.delete(listener); };
  }

  /** Relay receipt frames stay in the socket transport, never reaching bridge subscribers. Only a socket whose relay
   * selected the receipt subprotocol carries them; through an older relay the same frames are worker output and dropped. */
  private handlePromptReceiptFrame(ws: RuntimeTransportSocket, data: unknown): boolean {
    if (this.connectionTarget.kind !== "cloud" || typeof data !== "string" || data.length > 16_384 || !data.includes("\"CLOUD_PROMPT_RECEIPT")) return false;
    let frame: unknown;
    try { frame = JSON.parse(data); } catch { return false; }
    const type = (frame as { type?: unknown } | null)?.type;
    if (type !== "CLOUD_PROMPT_RECEIPT" && type !== "CLOUD_PROMPT_RECEIPTS") return false;
    const stream = CloudPromptReceiptStreamFrameSchema.safeParse(frame), receipt = stream.success ? null : CloudPromptReceiptFrameSchema.safeParse(frame);
    const value = stream.success ? stream.data : receipt?.success ? receipt.data : null;
    if (!value || ws.protocol !== CLOUD_PROMPT_RECEIPTS_PROTOCOL) return true;
    if (value.type === "CLOUD_PROMPT_RECEIPTS") this.receiptStream = { socket: ws, live: value.state !== "paused", generation: ++receiptStreamGenerations };
    for (const listener of this.promptReceiptListeners) {
      try { listener(value); } catch (error) { this.environment.logger.error("[Zeros] prompt receipt listener failed:", error); }
    }
    return true;
  }

  /** Relay AUTH and RENEWED frames stay in the socket transport, never reaching bridge subscribers. */
  private handleRolloverFrame(ws: RuntimeTransportSocket, epoch: number, data: unknown): boolean {
    if (this.connectionTarget.kind !== "cloud" || typeof data !== "string" || data.length > 4096 || !data.includes("\"CLOUD_CONNECTION_")) return false;
    let frame: unknown;
    try { frame = JSON.parse(data); } catch { return false; }
    const type = (frame as { type?: unknown } | null)?.type;
    if (type === "CLOUD_CONNECTION_AUTH") {
      const auth = CloudConnectionAuthFrameSchema.safeParse(frame);
      if (auth.success && this.renewCloudConnectionTicket) this.scheduleRollover(ws, epoch, auth.data, Number.NEGATIVE_INFINITY);
      return true;
    }
    if (type !== "CLOUD_CONNECTION_RENEWED") return false;
    const reply = CloudConnectionRenewedFrameSchema.safeParse(frame);
    const current = this.rollover;
    if (!reply.success || !current || current.socket !== ws || current.epoch !== epoch || current.request !== reply.data.requestId) return true;
    clearTimeout(current.timer); current.request = undefined;
    if (!("error" in reply.data)) this.scheduleRollover(ws, epoch, reply.data, current.presented);
    else if (reply.data.error.code === "binding_changed") current.stopped = true; // ends 1013 at expiry, then reconnects
    else this.retryRollover(current);
    return true;
  }

  private scheduleRollover(ws: RuntimeTransportSocket, epoch: number, schedule: { expiresAt: number; refreshAt: number; retryUntil: number }, presented: number): void {
    this.cancelRollover();
    const rollover: Rollover = { socket: ws, epoch, expiresAt: schedule.expiresAt, retryUntil: schedule.retryUntil, presented, attempt: 0 };
    this.rollover = rollover;
    rollover.timer = setTimeout(() => void this.attemptRollover(rollover), Math.max(0, schedule.refreshAt - Date.now()));
  }

  private rolloverCurrent(rollover: Rollover): boolean {
    return !this._disposed && !rollover.stopped && this.rollover === rollover && this.ws === rollover.socket &&
      rollover.epoch === this.connectionTargetEpoch;
  }

  private async attemptRollover(rollover: Rollover): Promise<void> {
    if (!this.rolloverCurrent(rollover) || rollover.request || Date.now() >= rollover.retryUntil) return;
    const id = createMessageId();
    rollover.request = id;
    let minted: Awaited<ReturnType<CloudConnectionTicketRenewer>>;
    try { minted = await this.renewCloudConnectionTicket!(Math.max(rollover.expiresAt, rollover.presented) + 1_000); }
    catch { if (this.rolloverCurrent(rollover) && rollover.request === id) { rollover.request = undefined; this.retryRollover(rollover); } return; }
    if (!this.rolloverCurrent(rollover) || rollover.request !== id) return;
    if (minted.tokenExpiresAt !== null) rollover.presented = Math.max(rollover.presented, minted.tokenExpiresAt);
    try { rollover.socket.send(JSON.stringify({ type: "CLOUD_CONNECTION_RENEW", id, ticket: minted.ticket })); }
    catch { rollover.request = undefined; this.retryRollover(rollover); return; }
    rollover.timer = setTimeout(() => {
      if (!this.rolloverCurrent(rollover) || rollover.request !== id) return;
      rollover.request = undefined; this.retryRollover(rollover);
    }, ROLLOVER_ACK_MS);
  }

  private retryRollover(rollover: Rollover): void {
    if (!this.rolloverCurrent(rollover)) return;
    const ceiling = Math.min(ROLLOVER_RETRY_CAP_MS, ROLLOVER_RETRY_MS * 2 ** rollover.attempt++);
    const delay = Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
    if (Date.now() + delay >= rollover.retryUntil) return;
    clearTimeout(rollover.timer);
    rollover.timer = setTimeout(() => void this.attemptRollover(rollover), delay);
  }

  private cancelRollover(): void {
    if (!this.rollover) return;
    clearTimeout(this.rollover.timer); this.rollover.stopped = true; this.rollover = null;
  }

  private cloudBackoffKey(): string | null {
    const target = this.connectionTarget;
    return target.kind === "cloud" ? cloudConnectBackoffKey({ organizationId: target.organizationId, workspaceId: target.workspaceId }) : null;
  }

  private refreshCurrentCloudTarget(): Promise<boolean> {
    if (this.cloudTargetRefreshPromise) return this.cloudTargetRefreshPromise;
    const current = this.connectionTarget;
    const refresh = this.refreshCloudConnectionTarget;
    if (current.kind !== "cloud" || !refresh) return Promise.resolve(false);
    const epoch = this.connectionTargetEpoch;
    this.cloudTargetRefreshPromise = (async () => {
      try {
        const candidate = parseRuntimeConnectionTarget(await refresh(current), Date.now(), this.environment);
        if (
          candidate.kind !== "cloud" ||
          candidate.runtimeId !== current.runtimeId ||
          candidate.organizationId !== current.organizationId ||
          candidate.workspaceId !== current.workspaceId ||
          candidate.connectionSequence !== current.connectionSequence + 1
        ) {
          throw new CloudRuntimeAccessError({ code: "cloud_workspace_access_superseded", status: 409 });
        }
        if (
          this._disposed || this._rejected ||
          epoch !== this.connectionTargetEpoch ||
          this.connectionTarget !== current
        ) {
          return true;
        }
        const previousKey = runtimeExecutionKey(this.executionIdentity);
        this.connectionTarget = candidate;
        this.cloudTargetNeedsRefresh = false;
        this.armConnectionTargetExpiry();
        if (runtimeExecutionKey(this.executionIdentity) !== previousKey) {
          this.notifyExecutionIdentityChanged();
        }
        return true;
      } catch (error) {
        if (this._disposed || epoch !== this.connectionTargetEpoch || this.connectionTarget !== current) return false;
        const failure = new CloudRuntimeAccessError(error);
        if (failure.category !== "transient" || failure.status >= 400 && failure.status < 500) {
          this.rejectCloudConnection(failure);
        }
        return false;
      } finally {
        this.cloudTargetRefreshPromise = null;
      }
    })();
    return this.cloudTargetRefreshPromise;
  }
  private rejectCloudConnection(failure: CloudRuntimeAccessError): void {
    // An expired readiness deadline counts as a failed connect for the next workspace open.
    if (failure.code === "cloud_actor_runtime_unavailable") recordCloudConnectFailure(this.cloudBackoffKey()!);
    this._rejected = true;
    this.lastRejection = { reason: `cloud-${failure.category}`, message: failure.message, code: failure.code };
    this.retireCloudConnection(failure);
    this.setStatus("disconnected");
    for (const listener of this.rejectionListeners) listener(this.lastRejection);
  }

  private cloudConnectWait(): number {
    // Ticket refreshes and replacement sockets spend the same foreground
    // allowance as the committed runtime handoff; neither can renew it.
    if (this.cloudConnectDeadline === null) {
      this.cloudConnectDeadline = Date.now() + CLOUD_CONNECT_GRACE_MS;
      this.cloudConnectTimer = setTimeout(() => this.rejectCloudConnection(
        new CloudRuntimeAccessError({ code: "cloud_actor_runtime_unavailable", status: 503 }),
      ), CLOUD_CONNECT_GRACE_MS);
    }
    return Math.max(0, this.cloudConnectDeadline - Date.now());
  }

  private clearCloudConnectWait(): void {
    if (this.cloudConnectTimer) clearTimeout(this.cloudConnectTimer);
    this.cloudConnectTimer = null;
    this.cloudConnectDeadline = null;
  }

  private retireCloudConnection(failure: Error): void {
    this.clearCloudConnectWait();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.connectionTargetExpiryTimer) clearTimeout(this.connectionTargetExpiryTimer);
    this.connectionTargetExpiryTimer = null;
    const socket = this.ws, pending = this.pendingWs;
    this.ws = null; this.pendingWs = null;
    this.handshakeReady = false; this._engineConnected = false;
    for (const request of this.pendingRequests.values()) { clearPendingRequest(request); request.reject(failure); }
    this.pendingRequests.clear();
    for (const request of this.queuedRequests) request.reject(failure);
    this.queuedRequests = [];
    try { socket?.close(); } catch { /* already dead */ }
    try { pending?.close(); } catch { /* already dead */ }
  }

}
