import { z } from "zod";
import { mainCloudRequestCensus } from "../cloud-request-census";
import {
  LOCAL_COMMAND_DEVICE_HEADERS, LOCAL_COMMAND_SYNC_HINTS_HEADER, LOCAL_COMMAND_HELD_HEARTBEAT_HEADER, LOCAL_COMMAND_MACHINE_HEADER, LOCAL_COMMAND_MAY_HAVE_RUN_HEADER, LocalCommandConnectReplySchema, LocalCommandDisconnectReplySchema, LocalCommandEventSchemas,
  LocalCommandNoticeSchema, LocalCommandPresenceSchema, LocalCommandRegistrationReplySchema, LocalCommandResultReplySchema, WorkspaceSyncFlagReplySchema,
  type LocalCommandDevice, type LocalCommandMacResult,
} from "@zeros/protocol/local-commands";
import { DeviceSyncConnectionsReplySchema, DIRECT_GRANT_LIFE_HEADER, DIRECT_GRANT_LIFE_HEADER_VALUE, DirectGrantLifeReplySchema,
  SyncGrantReplySchema, SyncRepositoryGrantReplySchema, SyncRepositoryListSchema, type SyncRepository } from "@zeros/protocol/workspace-sync";
import { NOTIFY_USER_TURN_KEY_HEADER } from "@zeros/protocol/notify-user";
import { APPROVALS_ELSEWHERE_FEATURE,
  DeviceApprovalsReplySchema, DevicePairingAppViewSchema, DevicePairingIssueReplySchema, type DeviceApprovalStatement, type DevicePairingConfirmRequest,
  type DevicePairingIssueRequest, type DevicePairingNonceRequest,
} from "@zeros/protocol/device-commands";
import { WORKSPACE_COMMAND_APPROVALS_FEATURE, type WorkspaceCommandAnswer } from "@zeros/protocol/workspace-commands";
import { ArchiveWorkspaceReplySchema } from "../workspace-sync/archive";
import type { CloudControlRoute } from "../../shared/cloud-request-census";

/** A control-plane refusal or an unusable reply. Never carries a body beyond its closed code. */
export class DeviceControlError extends Error {
  constructor(readonly status: number, readonly code: string) { super(`Local commands: ${code}`); }
}

type EventName = keyof typeof LocalCommandEventSchemas;
/** `socketLiveness` (a ready from the device topic offering device-socket-liveness-v1): no heartbeat POST is needed.
 * `mayHaveRun` (the topic offers device-may-have-run-v1): the server takes that word with an interruption. */
export type DeviceEvent = { [K in EventName]: { event: K; data: z.infer<(typeof LocalCommandEventSchemas)[K]>; socketLiveness?: boolean; mayHaveRun?: boolean } }[EventName];

const ERROR_BYTES = 8192, REPLY_BYTES = 256 * 1024;
const repository = z.string().max(201).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/);
const gitScopeReply = z.object({ workspace: z.object({ id: z.string().uuid(), organizationId: z.string().uuid(), repository }) });
const githubReadTokenReply = z.object({ token: z.string().min(1).max(8192).regex(/^[^\s\0]+$/), expiresAt: z.string().datetime(), repository });

async function bounded(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new DeviceControlError(response.status, "response_too_large");
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString("utf8");
}

/** The desktop's D and D+H routes of the Order 2 wire. H values bind to this
 * user's WorkOS session; they grant nothing on their own. */
export class DeviceControl {
  constructor(private readonly deps: { fetch: typeof fetch; baseUrl(): string; token(): Promise<string | null> }) {}

  /** `route`: its census name; null where the caller counts it (a workspace detail read, by reason). */
  private async send<T>(method: string, path: string, options: { route: CloudControlRoute | null; device?: LocalCommandDevice; body?: unknown; schema?: z.ZodType<T>; timeoutMs?: number; accept?: string; signal?: AbortSignal; syncField?: true; teamSharing?: true; machineId?: string | null; grantLife?: true; features?: string }): Promise<T> {
    const token = await this.deps.token();
    if (!token) throw new DeviceControlError(401, "unauthorized");
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(options.accept ? { accept: options.accept } : {}) };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    // A header, not a body field: older control planes refuse unknown body fields and ignore unknown headers.
    if (options.machineId) headers[LOCAL_COMMAND_MACHINE_HEADER] = options.machineId;
    // Order 3: replies carrying a connected-Macs row include `syncing` only when asked.
    // 12.z: syncWanted has its own opt-in beside the Order 3 syncing field; both always travel together here.
    if (options.syncField) { headers["x-zeros-sync"] = "1"; headers["x-zeros-sync-wanted"] = "1"; }
    if (options.teamSharing) { headers["x-zeros-team-sharing"] = "1"; headers["x-zeros-team-ownership"] = "1"; }
    // direct-grant-life-v1: only then may a terminal or read grant reply carry deadlineAt.
    if (options.grantLife) headers[DIRECT_GRANT_LIFE_HEADER] = DIRECT_GRANT_LIFE_HEADER_VALUE;
    if (options.features) headers["x-zeros-client-features"] = options.features;
    if (options.device) Object.assign(headers, {
      [LOCAL_COMMAND_DEVICE_HEADERS.deviceId]: options.device.deviceId,
      [LOCAL_COMMAND_DEVICE_HEADERS.registrationId]: options.device.registrationId,
      [LOCAL_COMMAND_DEVICE_HEADERS.instanceId]: options.device.instanceId,
    });
    if (options.route) mainCloudRequestCensus.route(options.route);
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    const response = await this.deps.fetch(`${this.deps.baseUrl()}${path}`, { method, redirect: "error", headers,
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    if (!response.ok) {
      let code = "unavailable";
      try { const value = JSON.parse(await bounded(response, ERROR_BYTES)) as { error?: { code?: unknown } }; if (typeof value.error?.code === "string") code = value.error.code.slice(0, 64); }
      catch { /* Only a closed code is kept. */ }
      throw new DeviceControlError(response.status, code);
    }
    if (response.status === 204 || !options.schema) { await response.body?.cancel().catch(() => {}); return undefined as T; }
    let value: unknown;
    try { value = JSON.parse(await bounded(response, REPLY_BYTES)); } catch (error) { if (error instanceof DeviceControlError) throw error; throw new DeviceControlError(response.status, "invalid_response"); }
    const parsed = options.schema.safeParse(value);
    if (!parsed.success) throw new DeviceControlError(response.status, "invalid_response");
    return parsed.data;
  }

  private device(deviceId: string) { return `/v1/cloud-v2/devices/${encodeURIComponent(deviceId)}`; }
  private request(device: LocalCommandDevice, requestId: string, action?: string) {
    return `${this.device(device.deviceId)}/requests/${encodeURIComponent(requestId)}${action ? `/${action}` : ""}`;
  }

  /** One PUT with exactly the capabilities given. A request id is idempotent only for its exact body, so the
   * caller (LocalCommandService) owns the id and the set, and changes them together. */
  register(deviceId: string, input: { requestId: string; name: string; capabilities: readonly string[] }, machineId?: string | null) {
    return this.send("PUT", this.device(deviceId), { route: "device_register", body: { requestId: input.requestId, name: input.name, capabilities: [...input.capabilities] }, schema: LocalCommandRegistrationReplySchema, machineId,
      features: WORKSPACE_COMMAND_APPROVALS_FEATURE });
  }
  unregister(device: LocalCommandDevice) { return this.send<void>("DELETE", this.device(device.deviceId), { route: "device_unregister", device, timeoutMs: 5_000 }); }
  heartbeat(device: LocalCommandDevice) { return this.send("POST", `${this.device(device.deviceId)}/heartbeat`, { route: "device_heartbeat", device, body: {}, schema: LocalCommandPresenceSchema }); }

  /** The account-level stream; read with parseEventStream. */
  async events(device: LocalCommandDevice, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
    const token = await this.deps.token();
    if (!token) throw new DeviceControlError(401, "unauthorized");
    mainCloudRequestCensus.route("device_events");
    const response = await this.deps.fetch(`${this.deps.baseUrl()}${this.device(device.deviceId)}/events`, { method: "GET", redirect: "error", signal,
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream", [LOCAL_COMMAND_DEVICE_HEADERS.deviceId]: device.deviceId,
        [LOCAL_COMMAND_DEVICE_HEADERS.registrationId]: device.registrationId, [LOCAL_COMMAND_DEVICE_HEADERS.instanceId]: device.instanceId,
        // 12.z: forwarded wanted changes arrive as this stream's presence event, and with device-sync-hints-v1 also as sync.
        "x-zeros-sync-wanted": "1", [LOCAL_COMMAND_SYNC_HINTS_HEADER]: "1", [LOCAL_COMMAND_HELD_HEARTBEAT_HEADER]: "1", [LOCAL_COMMAND_MAY_HAVE_RUN_HEADER]: "1", [NOTIFY_USER_TURN_KEY_HEADER]: "1" } });
    if (!response.ok || !response.body) {
      let code = "unavailable";
      try { const value = JSON.parse(await bounded(response, ERROR_BYTES)) as { error?: { code?: unknown } }; if (typeof value.error?.code === "string") code = value.error.code.slice(0, 64); } catch { /* closed code only */ }
      throw new DeviceControlError(response.status, code);
    }
    return response.body;
  }

  /** Pairing a device from a Cloud chat (`zeros connect zc-…`), from this app as its approver. */
  private pairing(workspaceId: string, pairingId?: string, action?: string) {
    return `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/device-pairings${pairingId ? `/${encodeURIComponent(pairingId)}` : ""}${action ? `/${action}` : ""}`;
  }
  pairingIssue(device: LocalCommandDevice, workspaceId: string, body: DevicePairingIssueRequest) {
    return this.send("POST", this.pairing(workspaceId), { route: "device_pairing", device, body, schema: DevicePairingIssueReplySchema });
  }
  pairingRead(device: LocalCommandDevice, workspaceId: string, pairingId: string) {
    return this.send("GET", this.pairing(workspaceId, pairingId), { route: "device_pairing", device, schema: DevicePairingAppViewSchema });
  }
  pairingReveal(device: LocalCommandDevice, workspaceId: string, pairingId: string, body: DevicePairingNonceRequest) {
    return this.send("POST", this.pairing(workspaceId, pairingId, "nonce"), { route: "device_pairing", device, body, schema: DevicePairingAppViewSchema });
  }
  pairingConfirm(device: LocalCommandDevice, workspaceId: string, pairingId: string, body: DevicePairingConfirmRequest) {
    return this.send("POST", this.pairing(workspaceId, pairingId, "confirm"), { route: "device_pairing", device, body, schema: DevicePairingAppViewSchema });
  }
  pairingCancel(device: LocalCommandDevice, workspaceId: string, pairingId: string) {
    return this.send<void>("DELETE", this.pairing(workspaceId, pairingId), { route: "device_pairing", device });
  }

  /** A paired machine's commands this app may decide as its approver (device-approvals.ts). */
  deviceApprovals(device: LocalCommandDevice) {
    return this.send("GET", "/v1/cloud-v2/device-approvals", { route: "device_approval", device, schema: DeviceApprovalsReplySchema, features: APPROVALS_ELSEWHERE_FEATURE });
  }
  deviceApprove(device: LocalCommandDevice, workspaceId: string, requestId: string, statement: DeviceApprovalStatement) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/device-approvals/${encodeURIComponent(requestId)}`,
      { route: "device_approval", device, body: statement, schema: z.object({ requestId: z.string().uuid(), decision: z.string() }).strict() });
  }
  /** The person's answer to a command for another of their Cloud workspaces. */
  workspaceCommandAnswer(device: LocalCommandDevice, workspaceId: string, requestId: string, answer: WorkspaceCommandAnswer) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/command-approvals/${encodeURIComponent(requestId)}`,
      { route: "device_approval", device, body: answer, schema: z.object({ requestId: z.string().uuid(), decision: z.string() }).strict() });
  }
  deviceApproverRevoke(device: LocalCommandDevice, keyId: string) {
    return this.send<void>("DELETE", `/v1/cloud-v2/device-approvers/${encodeURIComponent(keyId)}`, { route: "device_approval", device });
  }

  get(device: LocalCommandDevice, requestId: string) { return this.send("GET", this.request(device, requestId), { route: "command_get", device, schema: LocalCommandNoticeSchema }); }
  /** `challenge` and `approvedVia` are a paired machine's (its CLI sends them); this app never does. */
  received(device: LocalCommandDevice, requestId: string, challenge?: string) {
    return this.send("POST", this.request(device, requestId, "received"), { route: "command_received", device, body: challenge === undefined ? {} : { challenge }, schema: LocalCommandNoticeSchema });
  }
  claim(device: LocalCommandDevice, requestId: string, decision: "approve" | "deny", _approvedVia?: "terminal" | "app" | "always") {
    return this.send("POST", this.request(device, requestId, "claim"), { route: "command_claim", device, body: { decision }, schema: LocalCommandNoticeSchema });
  }
  result(device: LocalCommandDevice, requestId: string, result: LocalCommandMacResult) {
    return this.send("POST", this.request(device, requestId, "result"), { route: "command_result", device, body: { result }, schema: LocalCommandResultReplySchema, timeoutMs: 60_000 });
  }
  ack(device: LocalCommandDevice, requestId: string) { return this.send<void>("POST", this.request(device, requestId, "ack"), { route: "command_ack", device, body: {} }); }

  connect(device: LocalCommandDevice, workspaceId: string) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/macs/${encodeURIComponent(device.deviceId)}/connect`, { route: "mac_connect", device, body: {}, schema: LocalCommandConnectReplySchema , syncField: true });
  }
  /** Order 3: this Mac's syncing flag on its connected-Macs row. The one place the route is named. */
  setSyncing(device: LocalCommandDevice, workspaceId: string, syncing: boolean) {
    // This Mac's own switch: what it does (syncing) and what the person wants (wanted) move together.
    // A control plane without 12.z refuses the unknown field (400): keep the Order 3 flag there.
    const path = `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/macs/${encodeURIComponent(device.deviceId)}/sync`;
    return this.send("PUT", path, { route: "sync_flag", device, body: { syncing, wanted: syncing }, schema: WorkspaceSyncFlagReplySchema, syncField: true })
      .catch(error => {
        if (!(error instanceof DeviceControlError) || error.status !== 400) throw error;
        return this.send("PUT", path, { route: "sync_flag", device, body: { syncing }, schema: WorkspaceSyncFlagReplySchema, syncField: true });
      });
  }
  /** 12.z: this registration's live connections and what the person wants synced here; one keyset page. */
  syncConnections(device: LocalCommandDevice, cursor?: string) {
    return this.send("GET", `${this.device(device.deviceId)}/connections${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      { route: "device_connections", device, schema: DeviceSyncConnectionsReplySchema, syncField: true });
  }

  archiveWorkspaceState(device: LocalCommandDevice, workspaceId: string) {
    mainCloudRequestCensus.detail("local_command_archive");
    return this.send("GET", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}`, { route: null, device, schema: ArchiveWorkspaceReplySchema, teamSharing: true });
  }
  /** 12.z: another of this person's Macs should (not) sync this workspace; that Mac follows it. */
  setSyncWanted(device: LocalCommandDevice, workspaceId: string, targetDeviceId: string, wanted: boolean) {
    return this.send("PUT", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/macs/${encodeURIComponent(targetDeviceId)}/sync`, { route: "sync_wanted", device, body: { wanted }, schema: WorkspaceSyncFlagReplySchema, syncField: true });
  }
  /** Order 3: a single-use grant for this Mac's direct sync socket (never wakes the VM). `repository`
   * (sync-repositories-v1): that repository's socket, in a workspace of several; the reply must name it. */
  async syncGrant(device: LocalCommandDevice, workspaceId: string, repository?: SyncRepository) {
    const path = `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/sync/grant`;
    if (!repository) return this.send("POST", path, { route: "sync_grant", device, body: {}, schema: SyncGrantReplySchema });
    const reply = await this.send("POST", path, { route: "sync_grant", device, body: { repository }, schema: SyncRepositoryGrantReplySchema });
    if (reply.repository.position !== repository.position || reply.repository.repositoryId !== repository.repositoryId || reply.repository.folder !== repository.folder)
      throw new DeviceControlError(200, "invalid_response");
    return reply;
  }
  /** sync-repositories-v1: a workspace of several repositories' repositories, whether or not it is running. */
  syncRepositories(device: LocalCommandDevice, workspaceId: string, signal?: AbortSignal) {
    return this.send("GET", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/sync/repositories`, { route: "sync_repositories", device, schema: SyncRepositoryListSchema, signal });
  }
  /** P3: a single-use grant for this Mac's direct terminal socket (one per workspace, renewed every minute). */
  terminalGrant(device: LocalCommandDevice, workspaceId: string) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/terminal/grant`, { route: "terminal_grant", device, body: {}, grantLife: true, schema: DirectGrantLifeReplySchema });
  }
  /** A short Design grant. No workspace content is sent to this endpoint. */
  designGrant(device: LocalCommandDevice, workspaceId: string) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/design/grant`, { route: "design_grant", device, body: {}, grantLife: true, schema: DirectGrantLifeReplySchema });
  }

  /** Direct reads: a single-use grant for this Mac's read socket, renewed only while it reads. */
  readGrant(device: LocalCommandDevice, workspaceId: string) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/read/grant`, { route: "read_grant", device, body: {}, grantLife: true, schema: DirectGrantLifeReplySchema });
  }
  async workspaceGitScope(device: LocalCommandDevice, workspaceId: string, signal?: AbortSignal) {
    mainCloudRequestCensus.detail("local_command_git_scope");
    const { workspace } = await this.send("GET", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}`, { route: null, device, schema: gitScopeReply, syncField: true, teamSharing: true, signal });
    if (workspace.id !== workspaceId) throw new DeviceControlError(200, "invalid_response");
    return { organizationId: workspace.organizationId, repository: workspace.repository };
  }
  /** `repository` (sync-repositories-v1): that repository's read-only token, in a workspace of several. */
  githubReadToken(device: LocalCommandDevice, workspaceId: string, signal?: AbortSignal, repository?: SyncRepository) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/github-read-token`, { route: "github_read_token", device,
      body: repository ? { repository } : {}, schema: githubReadTokenReply, syncField: true, signal });
  }
  /** May name another of this person's Macs; H identifies the Mac asking. */
  disconnect(device: LocalCommandDevice, workspaceId: string, targetDeviceId: string) {
    return this.send("POST", `/v1/cloud-v2/workspaces/${encodeURIComponent(workspaceId)}/macs/${encodeURIComponent(targetDeviceId)}/disconnect`, { route: "mac_disconnect", device, body: {}, schema: LocalCommandDisconnectReplySchema , syncField: true });
  }
}

const MAX_EVENT_CHARS = 512 * 1024;

/** Named events of the device stream. Unknown names, malformed data and
 * comments are skipped; a duplicate notice never authorizes anything. */
export async function* parseEventStream(stream: ReadableStream<Uint8Array>): AsyncGenerator<DeviceEvent> {
  const reader = stream.getReader(), decoder = new TextDecoder();
  let buffer = "", name = "", data: string[] = [];
  const dispatch = (): DeviceEvent | undefined => {
    const event = name, text = data.join("\n"); name = ""; data = [];
    if (!(event in LocalCommandEventSchemas)) return undefined;
    try {
      const parsed = LocalCommandEventSchemas[event as EventName].safeParse(JSON.parse(text));
      return parsed.success ? { event, data: parsed.data } as DeviceEvent : undefined;
    } catch { return undefined; }
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > MAX_EVENT_CHARS) throw new DeviceControlError(200, "event_too_large");
      let newline: number;
      while ((newline = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + (buffer[newline] === "\r" ? 2 : 1));
        if (line === "") { const event = dispatch(); if (event) yield event; continue; }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":"), field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") name = value;
        else if (field === "data") data.push(value);
      }
    }
  } finally { await reader.cancel().catch(() => {}); }
}
