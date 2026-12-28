import { ACCOUNT_STREAM_TOPICS_FEATURE } from "@zeros/protocol/cloud-v2-account-stream";
import { previewControlPlaneBase } from "./dev-workos-auth-policy";
import { logSignedOut, type SignedOutReason } from "./auth-signed-out-log";
import { publishCloudCatalogSignal } from "./cloud-catalog-signals";
import { mainCloudRequestCensus } from "./cloud-request-census";
import type { AccountStreamTopicFallback, AccountStreamTopicHandler } from "./cloud-account-stream/topics";
const SNAPSHOT_TIMEOUT_MS = 10_000;
const SECURITY_SILENCE_MS = 60_000;
const SSE_WATCHDOG_MS = 150_000; // Two one-minute heartbeats plus scheduling slack.
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_SSE_EVENT_BYTES = 64 * 1024;
const MAX_STREAM_LIFETIME_MS = 15 * 60_000;
const RENEWAL_HANDOFF_MS = 5_000;
/** The snapshot is the periodic reconciliation (identity, scope written without an event, cursor sanity): resumes
 * replace it for at most this many renewals or this long. */
const MAX_RESUMES = 8;
const MAX_RESUME_AGE_MS = 30 * 60_000;
const MIN_STREAM_LIFETIME_MS = 1_000;
/** A failed reconciliation snapshot on the topic is tried again after this, doubling up to MAX_RESUME_AGE_MS. */
const TOPIC_RECONCILE_RETRY_MS = 60_000;
/** After the topic falls back for a reason the account stream may recover from (no ready socket, no answer, silence, a
 * revocation the snapshot then cleared), this session's stream uses the route this long before asking for the topic
 * again at a renewal, escalating while those asks keep failing; a subscribed topic resets it. */
export const SECURITY_TOPIC_COOL_OFFS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** Fallbacks that keep the session on the route until the next sign-in or app start: the server cannot carry the topic,
 * or it keeps ending. */
const STICKY_TOPIC_FALLBACKS: ReadonlySet<AccountStreamTopicFallback | "silent"> = new Set(["not_offered", "not_served", "ended_repeatedly"]);

const SECURITY_EVENT_KINDS = new Set([
  "account.cli_signed_in",
  "account.revoked",
  "account.authorization_changed",
  "session.revoked",
  "organization.access_revoked",
  "organization.authorization_changed",
  "organization.data_changed",
  "workspace.authorization_changed",
]);

export type DesktopSecurityEventKind =
  | "account.cli_signed_in"
  | "account.revoked"
  | "account.authorization_changed"
  | "session.revoked"
  | "organization.access_revoked"
  | "organization.authorization_changed"
  | "organization.data_changed"
  | "workspace.authorization_changed";

export type DesktopSecurityFrame = {
  event: string;
  id: string | null;
  data: string;
};

export type DesktopSecuritySession = {
  provider: "workos";
  accessToken: string;
  accountId?: string;
  sessionId?: string;
};

type SecuritySnapshot = {
  account: { id: string; status: "active"; revision: number };
  session: { id: string; status: "active" };
  organizations: Array<{
    id: string;
    role: "owner" | "admin" | "member";
    authorizationRevision: number;
    membershipRevision: number;
    dataRevision: number;
  }>;
  workspaces: Array<{id:string;organizationId:string;role:string;accessRevision:number;dataRevision:number}>;
  workspacesTruncated: boolean;
  cursor: number;
};

type SecurityEvent = {
  sequence: number;
  kind: DesktopSecurityEventKind;
  organizationId: string | null;
  workspaceId: string | null;
  accountRevision: number | null;
  authorizationRevision: number | null;
  dataRevision: number | null;
  payload: Record<string, unknown>;
  createdAt: string;
};

type MonitorLogger = Pick<Console, "warn" | "error"> &
  Partial<Pick<Console, "log">>;

/** How a closed security stream is reported. A long-lived stream dropped by
 * the network (sleep, a Wi-Fi or VPN change) surfaces from fetch as a
 * TypeError and reconnects with backoff: an ordinary event, not a warning. */
export function securityStreamEndLog(error: unknown): {
  level: "log" | "warn";
  message: string;
} {
  if (error instanceof TypeError)
    return {
      level: "log",
      message: "[auth-security] stream interrupted by the network; reconnecting",
    };
  return {
    level: "warn",
    message: `[auth-security] stream ended: ${
      error instanceof Error ? error.name : "unknown"
    }`,
  };
}

export type WorkOSDesktopSecurityMonitorOptions = {
  baseUrl: string;
  getSession(): Promise<DesktopSecuritySession | null>;
  clearSession(expected: { accountId: string; sessionId: string }): boolean;
  emit(name: string, payload: unknown): void;
  cliSignIn?(binding: { accountId: string; sessionId: string }, payload: Record<string, unknown>): void;
  fetch?: typeof fetch;
  now?: () => number;
  logger?: MonitorLogger;
  /** Test seam: snapshot behavior can be exercised without a live stream. */
  connectStreams?: boolean;
  /** account-stream-v1: the URL a ready frame offered, or null when the offer ended (signed out, or not offered). */
  accountStream?(url: string | null): void;
  /** topics-v1: carries this stream as the account stream's `security` topic while the socket serves it. */
  securityTopic?(handler: AccountStreamTopicHandler): { close(): void };
};

function timeout(delayMs: number, callback: () => void): NodeJS.Timeout {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return timer;
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function boundedJson(response: Response): Promise<unknown | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_JSON_BYTES) {
        await reader.cancel("response too large").catch(() => undefined);
        return null;
      }
      chunks.push(part.value.slice());
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function parseSnapshot(value: unknown): SecuritySnapshot | null {
  const root = record(value);
  const account = record(root?.account);
  const session = record(root?.session);
  const organizations = root?.organizations;
  if (
    !root ||
    !account ||
    !session ||
    typeof account.id !== "string" ||
    account.status !== "active" ||
    !safeInteger(account.revision, 1) ||
    typeof session.id !== "string" ||
    session.status !== "active" ||
    !Array.isArray(organizations) ||
    organizations.length > 10_000 ||
    !safeInteger(root.cursor)
  ) {
    return null;
  }
  const parsedOrganizations: SecuritySnapshot["organizations"] = [];
  const workspaces=root.workspaces??[];
  if(!Array.isArray(workspaces)||workspaces.length>1000||
    (root.workspacesTruncated!==undefined&&typeof root.workspacesTruncated!=="boolean")) return null;
  const parsedWorkspaces:SecuritySnapshot["workspaces"]=[];
  for(const item of workspaces) {
    const workspace=record(item);
    if(!workspace||typeof workspace.id!=="string"||typeof workspace.organizationId!=="string"
      ||!["viewer","prompter","developer","manager","owner"].includes(String(workspace.role))||!safeInteger(workspace.accessRevision,1)
      ||!safeInteger(workspace.dataRevision??1,1)) return null;
    parsedWorkspaces.push({id:workspace.id,organizationId:workspace.organizationId,role:String(workspace.role),accessRevision:workspace.accessRevision,dataRevision:(workspace.dataRevision??1) as number});
  }
  for (const item of organizations) {
    const organization = record(item);
    if (
      !organization ||
      typeof organization.id !== "string" ||
      !["owner", "admin", "member"].includes(String(organization.role)) ||
      !safeInteger(organization.authorizationRevision, 1) ||
      !safeInteger(organization.membershipRevision, 1) ||
      !safeInteger(organization.dataRevision, 1)
    ) {
      return null;
    }
    parsedOrganizations.push({
      id: organization.id,
      role: organization.role as "owner" | "admin" | "member",
      authorizationRevision: organization.authorizationRevision,
      membershipRevision: organization.membershipRevision,
      dataRevision: organization.dataRevision,
    });
  }
  return {
    account: {
      id: account.id,
      status: "active",
      revision: account.revision,
    },
    session: { id: session.id, status: "active" },
    organizations: parsedOrganizations,
    workspaces: parsedWorkspaces,
    workspacesTruncated: root.workspacesTruncated===true,
    cursor: root.cursor,
  };
}

function snapshotSignature(snapshot: SecuritySnapshot): string {
  return JSON.stringify([
    snapshot.account.id,
    snapshot.account.revision,
    snapshot.session.id,
    [...snapshot.organizations]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((organization) => [
        organization.id,
        organization.role,
        organization.authorizationRevision,
        organization.membershipRevision,
        organization.dataRevision,
      ]),
    [...snapshot.workspaces].sort((left,right)=>left.id.localeCompare(right.id))
      .map(workspace=>[workspace.id,workspace.organizationId,workspace.role,workspace.accessRevision,workspace.dataRevision]),
    snapshot.workspacesTruncated,
  ]);
}

function parseSecurityEvent(value: string): SecurityEvent | null {
  if (!value || value.length > MAX_SSE_EVENT_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  const event = record(parsed);
  if (
    !event ||
    !safeInteger(event.sequence, 1) ||
    typeof event.kind !== "string" ||
    !SECURITY_EVENT_KINDS.has(event.kind) ||
    (event.organizationId !== null &&
      typeof event.organizationId !== "string") ||
    (event.workspaceId != null && typeof event.workspaceId!=="string") ||
    (event.kind==="workspace.authorization_changed" && typeof event.workspaceId!=="string") ||
    (event.payload !== undefined && !record(event.payload)) ||
    typeof event.createdAt !== "string"
  ) {
    return null;
  }
  const nullableRevision = (value: unknown): number | null | undefined =>
    value === null ? null : safeInteger(value, 1) ? value : undefined;
  const accountRevision = nullableRevision(event.accountRevision);
  const authorizationRevision = nullableRevision(event.authorizationRevision);
  const dataRevision = nullableRevision(event.dataRevision);
  if (
    accountRevision === undefined ||
    authorizationRevision === undefined ||
    dataRevision === undefined
  ) {
    return null;
  }
  return {
    sequence: event.sequence,
    kind: event.kind as DesktopSecurityEventKind,
    organizationId: event.organizationId as string | null,
    workspaceId: (event.workspaceId??null) as string|null,
    accountRevision,
    authorizationRevision,
    dataRevision,
    payload: (record(event.payload) ?? {}) as Record<string, unknown>,
    createdAt: event.createdAt,
  };
}

function securityFrameData(data: string): Record<string, unknown> | null {
  if (!data || data.length > MAX_SSE_EVENT_BYTES) return null;
  try { return record(JSON.parse(data)); } catch { return null; }
}

/** security-resume-v1 (AUTH_EVENTS_RESUME): a planned renewal may reopen at its cursor without a snapshot. The stream
 * itself checks the session and replays every event after the cursor, so the snapshot would only repeat that. */
export function readyOffersResume(data: string): boolean {
  const features = securityFrameData(data)?.features;
  return Array.isArray(features) && features.includes("security-resume-v1");
}

/** Older servers omit the catalog hint feature from their ready frame. */
export function readyAnnouncesCatalogEvents(data: string): boolean {
  const features = securityFrameData(data)?.features;
  return Array.isArray(features) && features.includes("catalog-events-v1");
}

/** account-stream-v1: the ready frame's socket URL, only over wss and on the API's own site. A URL elsewhere could
 * receive this account's bearer token, so it is ignored. */
export function readyOffersAccountStream(data: string, baseUrl: string): string | null {
  if (!data || data.length > MAX_SSE_EVENT_BYTES) return null;
  try {
    const ready = JSON.parse(data) as { features?: unknown; accountStreamUrl?: unknown } | null;
    if (!Array.isArray(ready?.features) || !ready.features.includes("account-stream-v1")) return null;
    return accountStreamUrl(ready.accountStreamUrl, baseUrl);
  } catch { return null; }
}

/** topics-v1: the snapshot names the account stream when the server can carry this desktop's event streams on it, so
 * the socket opens without waiting for this monitor's own stream. Held to the same URL rules as the ready offer. */
export function snapshotOffersAccountStream(body: unknown, baseUrl: string): string | null {
  const root = record(body);
  const features = root?.accountStreamFeatures;
  if (!Array.isArray(features) || !features.includes(ACCOUNT_STREAM_TOPICS_FEATURE)) return null;
  return accountStreamUrl(root?.accountStreamUrl, baseUrl);
}

// The socket carries the account's bearer token: only over wss, to the API's own host and port, never to a neighbour
// under a shared suffix.
function accountStreamUrl(value: unknown, baseUrl: string): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value), api = new URL(baseUrl);
    if (url.protocol !== "wss:" || url.username || url.password || url.host !== api.host) return null;
    return url.href;
  } catch { return null; }
}

const CATALOG_CHANGES = new Set(["created", "document", "lifecycle", "pull_request", "deleted"]);
/** organization.data_changed for one cloud workspace (ids and the kind of change only, no workspace content).
 * `detail: false` (AUTH_EVENTS_CATALOG_SCOPE): the workspace's document did not change, only what its Git refs show. */
export function cloudCatalogChange(event: SecurityEvent): { organizationId: string; workspaceId: string; change: string; detail?: false } | null {
  if (event.kind !== "organization.data_changed" || !event.organizationId || event.payload.resource !== "cloud_workspace") return null;
  const { workspaceId, change } = event.payload;
  if (typeof workspaceId !== "string" || workspaceId.length > 64 || typeof change !== "string" || !CATALOG_CHANGES.has(change)) return null;
  return { organizationId: event.organizationId, workspaceId, change, ...(event.payload.detail === false ? { detail: false as const } : {}) };
}

export function desktopSecurityEventAction(
  kind: string,
): "sign_out" | "refresh" | "none" {
  if (kind === "account.revoked" || kind === "session.revoked") {
    return "sign_out";
  }
  if (kind === "account.cli_signed_in") return "none";
  return SECURITY_EVENT_KINDS.has(kind) ? "refresh" : "none";
}

/** Minimal bounded SSE parser. It accepts arbitrary chunk boundaries and
 * refuses an event that grows beyond the control-plane contract. */
export async function consumeSecurityEventStream(
  body: ReadableStream<Uint8Array>,
  onFrame: (frame: DesktopSecurityFrame) => void | Promise<void>,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let event = "message";
  let id: string | null = null;
  let data: string[] = [];
  let eventBytes = 0;

  const dispatch = async () => {
    if (data.length > 0) {
      await onFrame({ event, id, data: data.join("\n") });
    }
    event = "message";
    id = null;
    data = [];
    eventBytes = 0;
  };

  const line = async (raw: string) => {
    const value = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (value === "") {
      await dispatch();
      return;
    }
    if (value.startsWith(":")) return;
    eventBytes += Buffer.byteLength(value, "utf8") + 1;
    if (eventBytes > MAX_SSE_EVENT_BYTES) {
      throw new Error("security SSE event exceeded its bound");
    }
    const separator = value.indexOf(":");
    const field = separator < 0 ? value : value.slice(0, separator);
    let fieldValue = separator < 0 ? "" : value.slice(separator + 1);
    if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
    if (field === "event" && /^[a-z0-9._-]{1,128}$/.test(fieldValue)) {
      event = fieldValue;
    } else if (field === "id" && /^\d{1,16}$/.test(fieldValue)) {
      id = fieldValue;
    } else if (field === "data") {
      data.push(fieldValue);
    }
  };

  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      buffered += decoder.decode(part.value, { stream: true });
      if (Buffer.byteLength(buffered, "utf8") > MAX_SSE_EVENT_BYTES) {
        throw new Error("security SSE line exceeded its bound");
      }
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const current = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        await line(current);
        newline = buffered.indexOf("\n");
      }
    }
    buffered += decoder.decode();
    if (buffered) await line(buffered);
    await dispatch();
  } finally {
    reader.releaseLock();
  }
}

function accessTokenExpiration(accessToken: string): number | null {
  try {
    const encoded = accessToken.split(".")[1];
    if (!encoded) return null;
    const payload = JSON.parse(
      Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString(
        "utf8",
      ),
    ) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1_000
      : null;
  } catch {
    return null;
  }
}

function exactEventStream(response: Response): boolean {
  return (
    (response.headers.get("content-type") ?? "")
      .split(";", 1)[0]
      .trim()
      .toLowerCase() === "text/event-stream"
  );
}

/** catalog-delivery-v1: whether the server pushes this stream's notices under proof ("proven") or finds them by its
 * minute reread ("polled"). */
export type CatalogDelivery = "proven" | "polled";
/** The account stream's catalog-events-v1 state. `delivery`, `epoch` and `contactAt` are present only while the server
 * states delivery: `epoch` changes at every ready and every end of a stream, planned renewals included, and `contactAt`
 * is the last ready or heartbeat. */
export type CloudCatalogStreamState = { catalogEvents: boolean; delivery?: CatalogDelivery; epoch?: number; contactAt?: number };
/** The current state, for a renderer that subscribes after it was announced. */
let catalogStreamNow: CloudCatalogStreamState = { catalogEvents: false };
export function cloudCatalogStreamState(): CloudCatalogStreamState { return { ...catalogStreamNow }; }

/** The delivery a ready or heartbeat frame states; undefined when the server does not offer catalog-delivery-v1. */
export function frameCatalogDelivery(data: string): CatalogDelivery | undefined {
  const delivery = securityFrameData(data)?.delivery;
  return delivery === "proven" || delivery === "polled" ? delivery : undefined;
}

export class WorkOSDesktopSecurityMonitor {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly logger: MonitorLogger;
  private readonly baseUrl: string;
  private readonly connectStreams: boolean;
  private stopped = false;
  private lastContactAt = 0;
  private cursor = 0;
  private lastSnapshot: SecuritySnapshot | null = null;
  private snapshotAt = 0;
  private resumes = 0;
  private rerunRequested = false;
  private revalidation: Promise<
    "active" | "signed_out" | "transient" | "idle"
  > | null = null;
  private streamAbort: AbortController | null = null;
  private streamGeneration = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private renewalTimer: NodeJS.Timeout | undefined;
  private renewalDeadline = 0;
  /** The open stream's ready offered security-resume-v1, and the binding it was opened for. */
  private resumeOffered = false;
  private streamBinding: { accountId: string; sessionId: string } | null = null;

  private endRenewal(): void {
    clearTimeout(this.renewalTimer);
    this.renewalTimer = undefined;
    this.renewalDeadline = 0;
  }

  private catalogDisconnected(): void {
    this.endRenewal();
    this.catalogStreamEnded(false);
    this.setCatalogEvents(false);
  }

  /** A stream ended, planned or not: hints it would have pushed may arrive late, so its stated delivery ends with it. */
  private catalogStreamEnded(publish = true): void {
    if (this.catalogDelivery === undefined) return;
    this.catalogDelivery = undefined;
    this.catalogEpoch++;
    if (publish) this.publishCatalogStream(false);
  }

  constructor(private readonly options: WorkOSDesktopSecurityMonitorOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? console;
    this.connectStreams = options.connectStreams !== false;
    const url = new URL(options.baseUrl);
    const loopback =
      url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    // An origin, or a Zeros Dev preview's exact router base.
    const preview = previewControlPlaneBase(url);
    if (
      !preview &&
      ((url.protocol !== "https:" && !loopback) ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash)
    ) {
      throw new Error("Desktop security monitor requires an HTTPS or loopback origin");
    }
    this.baseUrl = preview ?? url.origin;
  }

  start(): void {
    this.stopped = false;
    void this.revalidate("launch", true);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.lastSnapshot = null;
    this.catalogDisconnected();
    this.disconnectStream();
    await this.revalidation;
  }

  private disconnectStream(): void {
    this.streamGeneration += 1;
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.topic?.close();
    this.topic = null;
    this.topicSession = null;
    clearTimeout(this.topicWatchdog);
    clearTimeout(this.topicReconcile);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private terminate(
    binding: { accountId: string; sessionId: string },
    reason: string,
    logged: { kind: SignedOutReason; status?: number } = { kind: "revoked" },
  ): "signed_out" {
    this.catalogDisconnected();
    this.disconnectStream();
    this.options.accountStream?.(null);
    this.lastSnapshot = null;
    if (this.options.clearSession(binding)) {
      logSignedOut(logged.kind, { code: reason, ...(logged.status !== undefined ? { status: logged.status } : {}) });
      this.options.emit("auth-security-revoked", { reason });
    }
    return "signed_out";
  }

  revalidate(
    _reason: string,
    force = false,
    resume = false,
  ): Promise<"active" | "signed_out" | "transient" | "idle"> {
    if (this.stopped) return Promise.resolve("idle");
    if (
      !force &&
      this.lastContactAt > 0 &&
      this.now() - this.lastContactAt < SECURITY_SILENCE_MS
    ) {
      return Promise.resolve("active");
    }
    if (this.revalidation) {
      // A forced request, such as an account switch, must bind the session that
      // is active now; the check in flight already read an earlier one.
      if (force) this.rerunRequested = true;
      return this.revalidation;
    }
    const task = (resume ? this.resumeNow() : this.revalidateNow()).finally(() => {
      if (this.revalidation === task) this.revalidation = null;
      if (this.rerunRequested && !this.stopped) {
        this.rerunRequested = false;
        void this.revalidate("rerun", true);
      }
    });
    this.revalidation = task;
    return task;
  }

  /** A planned renewal on a stream that offered security-resume-v1: reopen at the consumed cursor with the current
   * token. Anything else (another session, the handoff window passed) goes through the snapshot. */
  private async resumeNow(): Promise<"active" | "signed_out" | "transient" | "idle"> {
    const generation = this.streamGeneration, binding = this.streamBinding;
    let session: DesktopSecuritySession | null;
    try { session = await this.options.getSession(); } catch { return "transient"; }
    if (this.stopped) return "idle";
    if (!binding || !this.renewalTimer || this.now() >= this.renewalDeadline || generation !== this.streamGeneration
      || session?.provider !== "workos" || session.accountId !== binding.accountId || session.sessionId !== binding.sessionId
      || this.resumes >= MAX_RESUMES || this.now() - this.snapshotAt >= MAX_RESUME_AGE_MS || this.topicRetryDue(binding))
      return this.revalidateNow();
    this.resumes++;
    if (this.connectStreams) this.connectStream(session, binding, this.cursor, true);
    return "active";
  }

  private async revalidateNow(): Promise<
    "active" | "signed_out" | "transient" | "idle"
  > {
    const generation = this.streamGeneration;
    let session: DesktopSecuritySession | null;
    try {
      session = await this.options.getSession();
    } catch {
      return "transient";
    }
    if (
      session?.provider !== "workos" ||
      !session.accountId ||
      !session.sessionId
    ) {
      this.catalogDisconnected();
      this.disconnectStream();
      this.options.accountStream?.(null);
      this.lastSnapshot = null;
      return "idle";
    }
    const binding = {
      accountId: session.accountId,
      sessionId: session.sessionId,
    };
    const controller = new AbortController();
    const timer = timeout(SNAPSHOT_TIMEOUT_MS, () => controller.abort());
    let response: Response;
    try {
      mainCloudRequestCensus.route("auth_snapshot");
      response = await this.fetchImpl(`${this.baseUrl}/v1/auth/snapshot`, {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${session.accessToken}`,
        },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      return "transient";
    }
    try {
      if (response.status === 401 || response.status === 403) {
        const body = record(await boundedJson(response));
        const error = record(body?.error);
        const reason =
          typeof error?.code === "string"
            ? error.code
            : "authorization_rejected";
        return this.terminate(binding, reason, { kind: "snapshot_401", status: response.status });
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return "transient";
      }
      const body = await boundedJson(response);
      const snapshot = parseSnapshot(body);
      if (!snapshot) return "transient";
      if (
        snapshot.account.id !== binding.accountId ||
        snapshot.session.id !== binding.sessionId
      ) {
        return this.terminate(binding, "identity_mismatch");
      }
      this.lastContactAt = this.now();
      this.reconnectAttempt = 0;
      if (this.stopped) return "idle";
      if (generation !== this.streamGeneration) {
        // A revocation on the old stream may have interrupted its replacement's check.
        this.rerunRequested = true;
        return "idle";
      }
      const prior = this.lastSnapshot;
      const sameScope = prior !== null && !snapshot.workspacesTruncated &&
        snapshotSignature(prior) === snapshotSignature(snapshot);
      if (prior && !sameScope) {
        this.options.emit("auth-security-event", {
          kind: "snapshot.changed",
          organizationId: null,
          // Only the account's own revision says its authorization may have changed; organization and workspace data do not.
          accountRevisionChanged: prior.account.revision !== snapshot.account.revision,
        });
      }
      // The snapshot cursor is global. Advancing to it on renewal would skip committed
      // revocations and catalog notices between the two connections.
      const replay = sameScope && this.renewalTimer && this.now() < this.renewalDeadline && this.cursor <= snapshot.cursor;
      // topics-v1: open the socket now; this stream's own ready still confirms or withdraws the offer.
      const offered = snapshotOffersAccountStream(body, this.baseUrl);
      // A topic open for this session keeps delivering from its own position: the periodic snapshot only reconciles.
      // A cursor past the server's (a restored database) is corrected by subscribing again from the snapshot's.
      const kept = offered !== null && this.topic !== null && this.topicSession === binding.sessionId && this.cursor <= snapshot.cursor;
      if (!replay && !kept) this.catalogDisconnected();
      this.lastSnapshot = snapshot;
      this.snapshotAt = this.now(); this.resumes = 0;
      if (!replay && !kept) this.cursor = snapshot.cursor;
      if (offered) this.options.accountStream?.(offered);
      if (this.connectStreams && !kept && !(offered && this.connectTopic(binding))) this.connectStream(session, binding, this.cursor);
      if (this.topic) this.armTopicReconcile();
      return "active";
    } catch {
      return "transient";
    } finally {
      clearTimeout(timer);
    }
  }

  private connectStream(
    session: DesktopSecuritySession,
    binding: { accountId: string; sessionId: string },
    after: number,
    resumed = false,
  ): void {
    this.disconnectStream();
    if (this.stopped) return;
    const generation = this.streamGeneration;
    const controller = new AbortController();
    this.streamAbort = controller;
    this.resumeOffered = false;
    this.streamBinding = binding;
    const expiresAt = accessTokenExpiration(session.accessToken);
    const lifetime = Math.max(
      MIN_STREAM_LIFETIME_MS,
      Math.min(
        MAX_STREAM_LIFETIME_MS,
        (expiresAt ?? this.now() + MAX_STREAM_LIFETIME_MS) - this.now() - 30_000,
      ),
    );
    const renewAt = this.now() + lifetime;
    let planned = false;
    const lifetimeTimer = timeout(lifetime, () => {
      if (generation !== this.streamGeneration || controller.signal.aborted) return;
      planned = expiresAt !== null && this.catalogEvents && !this.renewalTimer && this.now() < renewAt + RENEWAL_HANDOFF_MS;
      if (planned) {
        this.renewalDeadline = this.now() + RENEWAL_HANDOFF_MS;
        this.renewalTimer = timeout(RENEWAL_HANDOFF_MS, () => this.catalogDisconnected());
      }
      controller.abort();
    });

    let watchdog: NodeJS.Timeout;
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = timeout(SSE_WATCHDOG_MS, () => controller.abort());
    };
    armWatchdog();
    controller.signal.addEventListener("abort", () => clearTimeout(watchdog), { once: true });
    void this.consumeConnection(
      session,
      binding,
      after,
      generation,
      controller,
      armWatchdog,
      resumed,
    )
      .catch((error) => {
        if (!controller.signal.aborted) {
          const ended = securityStreamEndLog(error);
          if (ended.level === "log" && this.logger.log)
            this.logger.log(ended.message);
          else this.logger.warn(ended.message);
        }
      })
      .finally(() => {
        clearTimeout(lifetimeTimer);
        clearTimeout(watchdog);
        if (
          this.stopped ||
          generation !== this.streamGeneration ||
          this.streamAbort !== controller
        ) {
          return;
        }
        this.streamAbort = null;
        this.catalogStreamEnded();
        if (!planned) this.catalogDisconnected();
        this.scheduleReconnect(planned && this.resumeOffered);
      });
  }

  private async consumeConnection(
    session: DesktopSecuritySession,
    binding: { accountId: string; sessionId: string },
    after: number,
    generation: number,
    controller: AbortController,
    armWatchdog: () => void,
    resumed: boolean,
  ): Promise<void> {
    mainCloudRequestCensus.route(resumed ? "auth_events_resume" : "auth_events");
    const response = await this.fetchImpl(
      `${this.baseUrl}/v1/auth/events?after=${encodeURIComponent(String(after))}`,
      {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${session.accessToken}`,
          "last-event-id": String(after),
        },
        signal: controller.signal,
      },
    );
    if (response.status === 401 || response.status === 403) {
      if (resumed) {
        // A resumed open stands in for the snapshot, so its refusal keeps the snapshot's reason code and log.
        const code = record(record(await boundedJson(response).catch(() => null))?.error)?.code;
        this.terminate(binding, typeof code === "string" ? code : "authorization_rejected", { kind: "snapshot_401", status: response.status });
        return;
      }
      await response.body?.cancel().catch(() => undefined);
      this.terminate(binding, "authorization_rejected", { kind: "revoked", status: response.status });
      return;
    }
    if (!response.ok || !response.body || !exactEventStream(response)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("security stream unavailable");
    }
    await consumeSecurityEventStream(response.body, async (frame) => {
      if (
        this.stopped ||
        generation !== this.streamGeneration ||
        controller.signal.aborted
      ) {
        return;
      }
      armWatchdog();
      this.securityFrame(frame, binding, after);
    });
  }

  /** One frame of this account's security stream, from the route's SSE or the account stream's topic. */
  private securityFrame(frame: DesktopSecurityFrame, binding: { accountId: string; sessionId: string }, after: number): void {
    if (frame.event === "ready" || frame.event === "heartbeat") {
      this.lastContactAt = this.now();
      this.reconnectAttempt = 0;
      const delivery = frameCatalogDelivery(frame.data);
      if (frame.event === "heartbeat") {
        this.catalogDelivery = delivery;
        this.catalogContactAt = this.lastContactAt;
        this.publishCatalogStream(true);
      }
      if (frame.event === "ready") {
        if (this.renewalTimer && (securityFrameData(frame.data)?.cursor !== after || this.now() >= this.renewalDeadline))
          this.catalogDisconnected();
        this.endRenewal();
        this.resumeOffered = readyOffersResume(frame.data);
        this.catalogEpoch++;
        this.catalogDelivery = delivery;
        this.catalogContactAt = this.lastContactAt;
        this.setCatalogEvents(readyAnnouncesCatalogEvents(frame.data));
        this.publishCatalogStream(false);
        // Each ready frame restates the offer. The account socket outlives this stream's own reconnects (every
        // token rollover); only a ready frame without the offer, or the end of the session, stops it.
        this.options.accountStream?.(readyOffersAccountStream(frame.data, this.baseUrl));
      }
      return;
    }
    const event = parseSecurityEvent(frame.data);
    // The unsequenced session.revoked (authority lost) is only a hint; the stream then ends and its reconnect must
    // judge the session through the snapshot, never a resume.
    if (!event || event.kind !== frame.event) { if (frame.event === "session.revoked") this.resumeOffered = false; return; }
    this.lastContactAt = this.now();
    this.reconnectAttempt = 0;
    const fresh = event.sequence > this.cursor;
    this.cursor = Math.max(this.cursor, event.sequence);
    if (event.kind === "account.cli_signed_in") {
      if (fresh) this.options.cliSignIn?.(binding, event.payload);
      return;
    }
    // A cloud workspace change on a catalog-events-v1 stream refreshes that organization's catalog, not /v1/me.
    const catalog = this.catalogEvents ? cloudCatalogChange(event) : null;
    if (catalog) {
      this.options.emit("cloud-catalog-changed", catalog);
      // Archive and sync followers read the document, which an upstream-only move leaves unchanged.
      if (catalog.detail !== false) publishCloudCatalogSignal({ kind: "hint", workspaceId: catalog.workspaceId });
      return;
    }
    const action = desktopSecurityEventAction(event.kind);
    if (action === "sign_out") {
      this.terminate(binding, event.kind);
      return;
    }
    if (action === "refresh") {
      this.options.emit("auth-security-event", event);
    }
  }

  /** topics-v1: the open `security` topic registration; a session whose registration fell back for good (until the next
   * sign-in or app start its stream uses the route); and one cooling off (SECURITY_TOPIC_COOL_OFFS_MS). */
  private topic: { close(): void } | null = null;
  private topicSession: string | null = null;
  private topicWatchdog: NodeJS.Timeout | undefined;
  private topicReconcile: NodeJS.Timeout | undefined;
  private topicFellBack: string | null = null;
  private topicCoolOff: { session: string; until: number; count: number } | null = null;

  /** The route's renewal asks for the topic again once this session's cool-off has passed. Closing the route first, the
   * topic and the route never both carry the stream. */
  private topicRetryDue(binding: { sessionId: string }): boolean {
    return !!this.options.securityTopic && this.topicCoolOff?.session === binding.sessionId && this.now() >= this.topicCoolOff.until
      && this.topicFellBack !== binding.sessionId;
  }

  /**
   * AUTH_EVENTS_TOPIC: while the snapshot offers topics-v1, this account's security events arrive on the account
   * stream's `security` topic instead of the route's own stream, resuming from the consumed cursor on every subscribe.
   * The socket renews its own token, so the topic has no lifetime. The route opens only after the topic falls back.
   */
  private connectTopic(binding: { accountId: string; sessionId: string }): boolean {
    if (!this.options.securityTopic || this.topicFellBack === binding.sessionId
      || this.topicCoolOff?.session === binding.sessionId && this.now() < this.topicCoolOff.until) return false;
    this.disconnectStream();
    if (this.stopped) return true;
    const generation = this.streamGeneration;
    const live = () => !this.stopped && generation === this.streamGeneration;
    // As the route's watchdog: a topic that stops speaking (it heartbeats each minute) is not trusted to carry revocations.
    const armWatchdog = () => {
      clearTimeout(this.topicWatchdog);
      this.topicWatchdog = timeout(SSE_WATCHDOG_MS, () => { if (live()) this.topicFallback(binding, "silent"); });
    };
    const frame = (event: string, data: unknown, offset?: number) => {
      const text = JSON.stringify(data);
      if (text === undefined || Buffer.byteLength(text, "utf8") > MAX_SSE_EVENT_BYTES) return;
      this.securityFrame({ event, id: offset === undefined ? null : String(offset), data: text }, binding, this.cursor);
    };
    this.topicSession = binding.sessionId;
    this.topic = this.options.securityTopic({
      request: () => ({ topic: "security", afterOffset: this.cursor }),
      subscribed: ready => {
        if (!live()) return;
        if (this.topicCoolOff?.session === binding.sessionId) this.topicCoolOff = null;
        armWatchdog(); frame("ready", ready);
      },
      message: (event, data, offset) => { if (!live()) return; armWatchdog(); frame(event, data, offset); },
      interrupted: () => {
        if (!live()) return;
        clearTimeout(this.topicWatchdog);
        this.catalogDisconnected();
      },
      fallback: reason => { if (live()) this.topicFallback(binding, reason); },
    });
    return true;
  }

  /** The topic never renews, so nothing else would take the snapshot: it still reconciles identity and scope written
   * without an event as often as resumes allow the route to skip it. */
  private armTopicReconcile(delay = MAX_RESUME_AGE_MS, attempt = 0): void {
    clearTimeout(this.topicReconcile);
    this.topicReconcile = timeout(delay, () => {
      if (!this.topic || this.stopped) return;
      // A successful snapshot arms the next one; a transient failure keeps the topic and tries again sooner.
      void this.revalidate("reconcile", true).then(outcome => {
        if (outcome === "transient" && this.topic && !this.stopped)
          this.armTopicReconcile(Math.min(MAX_RESUME_AGE_MS, TOPIC_RECONCILE_RETRY_MS * 2 ** attempt), attempt + 1);
      });
    });
  }

  /** The topic stopped carrying this stream: the route resumes from the consumed cursor with the session's current token.
   * A revocation, or another session by now, is judged by the snapshot first. */
  private topicFallback(binding: { accountId: string; sessionId: string }, reason: AccountStreamTopicFallback | "silent"): void {
    let coolOff = "";
    if (STICKY_TOPIC_FALLBACKS.has(reason)) this.topicFellBack = binding.sessionId;
    else {
      const count = this.topicCoolOff?.session === binding.sessionId ? this.topicCoolOff.count : 0;
      const ms = SECURITY_TOPIC_COOL_OFFS_MS[Math.min(count, SECURITY_TOPIC_COOL_OFFS_MS.length - 1)]!;
      this.topicCoolOff = { session: binding.sessionId, until: this.now() + ms, count: count + 1 };
      coolOff = ` (route for ${ms / 60_000} min)`;
    }
    this.disconnectStream();
    this.catalogDisconnected();
    this.logger.log?.(`[auth-security] security topic fell back: ${reason}${coolOff}`);
    const next = this.streamGeneration;
    if (reason === "revoked") { void this.revalidate("topic_revoked", true); return; }
    void this.options.getSession().catch(() => null).then(session => {
      if (this.stopped || next !== this.streamGeneration) return;
      if (session?.provider === "workos" && session.accountId === binding.accountId && session.sessionId === binding.sessionId) {
        if (this.connectStreams) this.connectStream(session, binding, this.cursor);
      } else void this.revalidate("topic_fallback", true);
    });
  }

  private catalogEvents = false;
  private catalogDelivery: CatalogDelivery | undefined;
  private catalogEpoch = 0;
  private catalogContactAt = 0;
  private catalogPublished = "";
  private catalogState(): CloudCatalogStreamState {
    return this.catalogEvents && this.catalogDelivery
      ? { catalogEvents: true, delivery: this.catalogDelivery, epoch: this.catalogEpoch, contactAt: this.catalogContactAt }
      : { catalogEvents: this.catalogEvents };
  }
  private setCatalogEvents(on: boolean): void {
    catalogStreamNow = this.catalogState();
    if (on === this.catalogEvents) return;
    this.catalogEvents = on;
    catalogStreamNow = this.catalogState();
    this.catalogPublished = JSON.stringify({ ...catalogStreamNow, contactAt: undefined });
    this.options.emit("cloud-catalog-stream", catalogStreamNow);
    publishCloudCatalogSignal({ kind: "stream", live: on });
  }
  /** Only while the server states delivery: a change of it, or of the epoch, at once; and each heartbeat, so its contact
   * stays current. Without the offer the renderer sees exactly the catalog-events-v1 announcements. */
  private publishCatalogStream(contact: boolean): void {
    const state = this.catalogState();
    const key = JSON.stringify({ ...state, contactAt: undefined });
    catalogStreamNow = state;
    if (key === this.catalogPublished && !(contact && state.delivery)) return;
    this.catalogPublished = key;
    this.options.emit("cloud-catalog-stream", state);
  }

  private scheduleReconnect(resume = false): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(60_000, 1_000 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    this.reconnectTimer = timeout(delay, () => {
      this.reconnectTimer = null;
      void this.revalidate("reconnect", true, resume).then((outcome) => {
        if (outcome === "transient") {
          this.catalogDisconnected();
          this.scheduleReconnect();
        }
      });
    });
  }
}
