import { z } from "zod";
import { WorkspaceHistoryStateSchema, WorkspaceMessageRowSchema, transcriptFits } from "./workspace-transcript";
import { RemoteAgentRowSchema, RemoteTranscriptTextSchema, REMOTE_AGENT_PROVIDERS, type RemoteAgentSpeed } from "./remote-agents";
import { RemoteOperationNameSchema, UnsupportedOperationSchema, type UnsupportedOperation } from "./remote-operation-catalog";
import {
  RemoteOperationOutcomeSchema, RemoteOperationReceiptSchema, RemotePrincipalSchema, RemoteWorkspaceBindingSchema,
  canonicalRemoteJson, negotiateRemoteVersion,
} from "./remote-host";

// This opt-in exchange runs inside an authenticated transport. Its versions are
// independent of CONNECTED, device-key admission and the Relay record protocol.
export const WORKSPACE_CLIENT_PROTOCOL = "zeros.workspace" as const;
const version = z.literal(1);
const id = z.string().max(256).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const uuid = RemoteOperationReceiptSchema.shape.operationId;
const time = z.int().nonnegative();
const distinct = (values: readonly unknown[]) => new Set(values).size === values.length;

const identity = {
  accountId: id, deviceId: id, owner: z.enum(["personal", "organization"]), ownerId: id,
  projectId: id, repositoryId: id, workspaceId: id, chatId: id, accessRevision: id,
};
export const WorkspaceScopeSchema = z.discriminatedUnion("placement", [
  z.strictObject({ ...identity, placement: z.literal("local"), accountId: id.nullable(), profileId: id }),
  z.strictObject({ ...identity, placement: z.literal("cloud"), ownerId: uuid, workspaceId: uuid }),
  z.strictObject({
    ...identity, placement: z.literal("remote"), pairingId: id,
    hostId: RemotePrincipalSchema.shape.hostId, profileId: RemotePrincipalSchema.shape.profileId,
    deviceId: RemotePrincipalSchema.shape.controllerId, grantEpoch: RemotePrincipalSchema.shape.grantEpoch,
    workspaceId: RemoteWorkspaceBindingSchema.shape.workspaceId,
    bindingGeneration: RemoteWorkspaceBindingSchema.shape.generation,
  }),
]);
export type WorkspaceScope = z.infer<typeof WorkspaceScopeSchema>;

export function workspaceScopeKey(scope: WorkspaceScope): string {
  return canonicalRemoteJson(WorkspaceScopeSchema.parse(scope));
}

const capability = z.enum([
  "view", "history", "transcript", "snapshot", "replay", "pending", "answer", "status", "prompt", "runtime", "operate",
  "notifications", "browser", "preview", "ports", "browser-use", "computer-use",
  "ios-simulator", "android-emulator", "design", "design-capture",
]);
export type WorkspaceCapability = z.infer<typeof capability>;

function supports(names: readonly string[], name: WorkspaceCapability): boolean {
  if (!names.includes(name)) return false;
  // A lost acknowledgement must be recoverable without another send.
  if (name === "prompt" || name === "answer" || name === "operate") return names.includes("status");
  // A snapshot carries the view, a page of messages and the pending asks.
  return name !== "snapshot" || (names.includes("view") && names.includes("history") && names.includes("pending"));
}

const channel = { scope: WorkspaceScopeSchema, connectionId: uuid };
const handshake = { ...channel, protocol: z.literal(WORKSPACE_CLIENT_PROTOCOL) };
export const WorkspaceHelloSchema = z.strictObject({
  ...handshake, versions: z.array(z.int().positive()).min(1).max(16).refine(distinct),
  capabilities: z.array(z.string().max(64).regex(/^[a-z][a-z0-9.-]*$/)).max(64).refine(distinct),
});
export type WorkspaceHello = z.infer<typeof WorkspaceHelloSchema>;
export const WorkspaceSessionSchema = z.strictObject({
  ...handshake, version, capabilities: z.array(capability).max(capability.options.length).refine(distinct),
});
export type WorkspaceSession = z.infer<typeof WorkspaceSessionSchema>;

const failure = z.enum([
  "invalid-frame", "version-mismatch", "scope-changed", "stale-connection", "stale-request",
  "unsupported", "denied", "expired", "revoked", "offline", "resync-required", "unavailable",
]);
type Failure = { ok: false; code: z.infer<typeof failure>; unsupported?: UnsupportedOperation };
export type WorkspaceClientResult<T> = { ok: true; value: T } | Failure;
const fail = (code: Failure["code"]): Failure => ({ ok: false, code });
const success = <T>(value: T) => ({ ok: true as const, value });

type Channel = Pick<WorkspaceHello, "scope" | "connectionId">;

function channelMismatch(expected: Channel, actual: Channel) {
  if (workspaceScopeKey(expected.scope) !== workspaceScopeKey(actual.scope)) return fail("scope-changed");
  if (expected.connectionId !== actual.connectionId) return fail("stale-connection");
}

export function negotiateWorkspaceSession(
  input: unknown, authorizedScope: WorkspaceScope, available: readonly WorkspaceCapability[],
): WorkspaceClientResult<WorkspaceSession> {
  const parsed = WorkspaceHelloSchema.safeParse(input);
  if (!parsed.success) return fail("invalid-frame");
  const hello = parsed.data;
  if (workspaceScopeKey(authorizedScope) !== workspaceScopeKey(hello.scope)) return fail("scope-changed");
  if ("error" in negotiateRemoteVersion(hello.versions, [version.value])) return fail("version-mismatch");
  return success({
    protocol: WORKSPACE_CLIENT_PROTOCOL, version: version.value,
    scope: hello.scope, connectionId: hello.connectionId,
    capabilities: capability.options.filter(name => supports(available, name) && supports(hello.capabilities, name)),
  });
}

export function acceptWorkspaceSession(offer: WorkspaceHello | null, input: unknown): WorkspaceClientResult<WorkspaceSession> {
  if (!offer) return fail("stale-connection");
  const parsed = WorkspaceSessionSchema.safeParse(input);
  if (!parsed.success) return fail("invalid-frame");
  const session = parsed.data;
  const mismatch = channelMismatch(offer, session);
  if (mismatch) return mismatch;
  if (!offer.versions.includes(session.version)) return fail("version-mismatch");
  if (session.capabilities.some(name => !offer.capabilities.includes(name) || !supports(session.capabilities, name)))
    return fail("unsupported");
  return success(session);
}

const pageSize = z.int().min(1).max(100);
const transcriptLimit = 1000;
const cursor = z.strictObject({ scope: WorkspaceScopeSchema, streamId: id, sequence: z.int().nonnegative() });
export type WorkspaceCursor = z.infer<typeof cursor>;
const permission = z.strictObject({ permissionId: id, turnId: id, resolverEpoch: z.int().positive(), expiresAt: time });
export type WorkspacePermission = z.infer<typeof permission>;
const pending = z.array(permission).max(64).refine(rows => distinct(rows.map(row => row.permissionId)));
/** The largest params or read answer one frame carries. */
const jsonLimit = 4 * 1024 * 1024;
function plainJson(value: unknown): boolean {
  try { return canonicalRemoteJson(value).length <= jsonLimit; }
  catch { return false; }
}
// Checked in place: parsing into a copy could drop a key the host's digest of the original covers.
const json = z.custom<unknown>(value => value !== undefined && plainJson(value));
const params = z.custom<Record<string, unknown>>(value => !!value && typeof value === "object" && !Array.isArray(value) && plainJson(value));
const operation = { operation: RemoteOperationNameSchema, params };
const prompt = z.strictObject({ operationId: uuid, text: RemoteTranscriptTextSchema.regex(/\S/) });
const envelope = { ...channel, requestId: uuid };

export const WorkspaceRequestSchema = z.discriminatedUnion("method", [
  z.strictObject({ ...envelope, method: z.literal("view") }),
  z.strictObject({ ...envelope, method: z.literal("history"), limit: pageSize, before: id.optional() }),
  z.strictObject({
    ...envelope, method: z.literal("transcript"), limit: z.int().min(1).max(transcriptLimit),
    beforeMsgId: WorkspaceMessageRowSchema.shape.msgId.optional(),
  }),
  z.strictObject({ ...envelope, method: z.literal("snapshot") }),
  z.strictObject({ ...envelope, method: z.literal("replay"), cursor, limit: pageSize }),
  z.strictObject({ ...envelope, method: z.literal("pending") }),
  z.strictObject({
    ...envelope, method: z.literal("answer"), operationId: uuid, permission,
    decision: z.enum(["allow-once", "deny"]),
  }),
  z.strictObject({ ...envelope, method: z.literal("prompt"), ...prompt.shape }),
  // Only a session that negotiated `operate` sends or receives these fields: an earlier peer refuses them.
  z.strictObject({ ...envelope, method: z.literal("status"), operationId: uuid, change: z.strictObject(operation).optional() }),
  z.strictObject({ ...envelope, method: z.literal("runtime") }),
  z.strictObject({ ...envelope, method: z.literal("read"), ...operation }),
  z.strictObject({ ...envelope, method: z.literal("operate"), operationId: uuid, ...operation }),
]);
export type WorkspaceRequest = z.infer<typeof WorkspaceRequestSchema>;

const message = z.strictObject({ id, role: z.enum(["user", "agent", "notice"]), text: RemoteTranscriptTextSchema });
const page = {
  messages: z.array(message).max(100).refine(rows => distinct(rows.map(row => row.id))),
  before: id.nullable(),
};
// Message IDs can be object property names. Record parsing can silently drop such keys.
const transcriptSenders = z.preprocess(
  value => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null,
  z.array(z.tuple([WorkspaceMessageRowSchema.shape.msgId, z.strictObject({ userId: z.uuid() }).nullable()])).max(transcriptLimit + 1),
).transform(entries => Object.fromEntries(entries));
const transcript = z.strictObject({
  messages: z.array(WorkspaceMessageRowSchema).max(transcriptLimit),
  turnOpening: WorkspaceMessageRowSchema.optional(),
  historyState: WorkspaceHistoryStateSchema.optional(),
  messageFeed: z.strictObject({ epoch: z.string().min(1).max(256), sequence: time }).optional(),
  senders: transcriptSenders.optional(),
}).refine(({ messages, turnOpening, senders }) => {
  if (turnOpening && !messages.length) return false;
  const rows = turnOpening ? [turnOpening, ...messages] : messages;
  const ids = new Set(rows.map(row => row.msgId));
  return ids.size === rows.length && (!senders || Object.keys(senders).every(key => ids.has(key))) && transcriptFits(rows);
});
export type WorkspaceTranscriptWindow = z.infer<typeof transcript>;
const view = z.strictObject({ revision: id, state: z.enum(["idle", "working", "needs-answer", "stopped", "error"]) });
const event = z.strictObject({
  sequence: z.int().positive(), type: z.enum(["changed", "permissions-changed", "status-changed"]),
});
const status = z.strictObject({
  operationId: uuid, state: z.union([RemoteOperationReceiptSchema.shape.state, z.literal("unconfirmed")]),
});
const outcome = { outcome: RemoteOperationOutcomeSchema.optional() };
const runtime = z.strictObject({
  agent: RemoteAgentRowSchema,
  setup: z.array(z.enum(["existing", "verified-install", "host-terminal", "remote-sign-in", "update", "rollback"])).max(6).refine(distinct),
  logins: z.array(z.enum(["machine", "personal-cloud", "organization-cloud"])).max(3).refine(distinct),
});
const result = z.discriminatedUnion("method", [
  z.strictObject({ method: z.literal("view"), view }),
  z.strictObject({ method: z.literal("history"), ...page }),
  z.strictObject({ method: z.literal("transcript"), window: transcript }),
  z.strictObject({ method: z.literal("snapshot"), view, ...page, cursor, permissions: pending }),
  z.strictObject({ method: z.literal("replay"), streamId: id, events: z.array(event).max(100), hasMore: z.boolean() }),
  z.strictObject({ method: z.literal("pending"), permissions: pending }),
  z.strictObject({ method: z.literal("answer"), ...status.shape }),
  z.strictObject({ method: z.literal("prompt"), ...status.shape }),
  z.strictObject({ method: z.literal("status"), ...status.shape, ...outcome }),
  z.strictObject({ method: z.literal("runtime"), providers: z.array(runtime).max(REMOTE_AGENT_PROVIDERS.length).refine(rows => distinct(rows.map(row => row.agent.provider))) }),
  z.strictObject({ method: z.literal("read"), operation: RemoteOperationNameSchema, value: json }),
  z.strictObject({ method: z.literal("operate"), ...status.shape, ...outcome }),
  z.strictObject({ method: z.literal("unsupported"), ...UnsupportedOperationSchema.shape }),
  z.strictObject({ method: z.literal("error"), code: failure }),
]);
export const WorkspaceReplySchema = z.strictObject({ ...envelope, result });
export type WorkspaceReply = z.infer<typeof WorkspaceReplySchema>;
export const WorkspaceNotificationSchema = z.discriminatedUnion("type", [
  z.strictObject({ scope: WorkspaceScopeSchema, type: z.literal("permission"), expiresAt: time }),
  z.strictObject({ scope: WorkspaceScopeSchema, type: z.literal("changed") }),
  z.strictObject({ scope: WorkspaceScopeSchema, type: z.literal("revoked") }),
]);
export type WorkspaceNotification = z.infer<typeof WorkspaceNotificationSchema>;

/** One previously authenticated channel per attachment. Pausing closes the
 * channel. Resuming negotiates a fresh connectionId before replay or reads. */
export interface WorkspaceClientTransport {
  connect(hello: WorkspaceHello): Promise<unknown>;
  request(request: WorkspaceRequest): Promise<unknown>;
  close(): void;
}

type RemoteScope = Extract<WorkspaceScope, { placement: "remote" }>;
/** A file that lies with the workspace already. The message only names it. */
export interface PromptFile { attachmentId: string; name: string; mimeType: string; size: number }
/** With a file it can be without words. */
type QueuedPrompt = Readonly<z.infer<typeof prompt>> & { readonly files?: readonly PromptFile[] };

/** Only the originating device keeps drafts. Mark a prompt uncertain durably
 * before handing its immutable id and text to a transport. */
export interface RemotePromptQueue {
  list(scope: RemoteScope): Promise<readonly (QueuedPrompt & { state: "unsent" | "uncertain" | "waiting" })[]>;
  putUnsent(scope: RemoteScope, draft: QueuedPrompt): Promise<void>;
  cancelUnsent(scope: RemoteScope, operationId: string): Promise<boolean>;
  claimUnsent(scope: RemoteScope, operationId: string, expectedText?: string): Promise<QueuedPrompt | null>;
  settle(scope: RemoteScope, operationId: string): Promise<void>;
}

/** Why a saved prompt waits for the person: it was written for a pairing or workspace binding that is no longer the current one. */
export type PromptHold = "pairing-changed" | "workspace-changed";
/** `waiting`: the host has it in its own queue. The device keeps its copy until the turn starts or the host drops it. */
export type DevicePrompt = QueuedPrompt & {
  modeId?: string | null; modelId?: string | null; effort?: string | null; speed?: RemoteAgentSpeed; state: "unsent" | "uncertain" | "waiting"; held?: PromptHold;
  /** The waiting one whose place this took on its computer. */
  replaces?: string;
};

/**
 * The device's own queue. Its key is the account, host, profile, workspace and
 * chat: a change of access never hides a prompt, and delivery checks access
 * itself. A held prompt is sent only after the person saves it again.
 * `putUnsent` rejects with a `WorkspaceStorageFailure` as the error's `code`.
 */
export interface DevicePromptQueue extends RemotePromptQueue {
  list(scope: RemoteScope): Promise<readonly DevicePrompt[]>;
  putUnsent(scope: RemoteScope, draft: Omit<DevicePrompt, "state" | "held">): Promise<void>;
  /** The host queued it: later prompts may follow, and only the turn's start settles it. */
  noteWaiting(scope: RemoteScope, operationId: string): Promise<void>;
  /** The person's own choice to stop following a send that may have run. */
  dismissUncertain(scope: RemoteScope, operationId: string): Promise<boolean>;
  /** The host refused or dropped it. The text is kept, and sending it again is a new prompt with a new id. */
  retainFailedDraft(scope: RemoteScope, operationId: string): Promise<void>;
  failedDrafts(scope: RemoteScope): Promise<readonly QueuedPrompt[]>;
  dismissFailedDraft(scope: RemoteScope, operationId: string): Promise<boolean>;
}
export type WorkspaceStorageFailure = "full" | "locked" | "unavailable";

type HistoryPage = Extract<WorkspaceReply["result"], { method: "history" }>;
export interface WorkspaceHistoryCache {
  read(scope: WorkspaceScope): Promise<HistoryPage | null>;
  store(scope: WorkspaceScope, page: HistoryPage): Promise<void>;
  purge(scope: WorkspaceScope): Promise<void>;
}

/** Everything saved for an account, or for one host, workspace or chat of it. */
export type HistoryOwner = { accountId: string | null } & (
  { hostId?: undefined } | { hostId: string; workspaceId?: undefined } | { hostId: string; workspaceId: string; chatId?: string });

/** Saved history a person turned on. Its key is the whole scope, access revision included. */
export interface DeviceHistoryCache extends WorkspaceHistoryCache {
  /** `openUntil`: an organization's page stops opening then, though the device stays offline. */
  store(scope: WorkspaceScope, page: HistoryPage, options?: { openUntil?: number }): Promise<void>;
  /** Lost access, whatever revision a page was saved under. Needs no keychain, and stops a page still being saved. */
  clear(owner: HistoryOwner): void;
}

function requestMismatch(session: WorkspaceSession, request: WorkspaceRequest): Failure | undefined {
  const mismatch = channelMismatch(session, request);
  if (mismatch) return mismatch;
  const { method } = request;
  if (!supports(session.capabilities, method === "read" || (method === "status" && request.change) ? "operate" : method))
    return fail("unsupported");
  if (request.method === "replay" && workspaceScopeKey(request.cursor.scope) !== workspaceScopeKey(session.scope))
    return fail("scope-changed");
}

// The destination supplies the current pending ask, never a cached card
// or notification. It must still recheck its live grant at the effect.
export function checkWorkspaceRequest(
  session: WorkspaceSession, input: unknown, now: number,
  live?: WorkspacePermission & { scope: WorkspaceScope },
): WorkspaceClientResult<WorkspaceRequest> {
  const parsed = WorkspaceRequestSchema.safeParse(input);
  if (!parsed.success) return fail("invalid-frame");
  const request = parsed.data;
  const mismatch = requestMismatch(session, request);
  if (mismatch) return mismatch;
  if (request.method === "answer") {
    const ask = request.permission;
    if (!live || live.permissionId !== ask.permissionId || live.turnId !== ask.turnId || live.resolverEpoch !== ask.resolverEpoch ||
        live.expiresAt !== ask.expiresAt || workspaceScopeKey(live.scope) !== workspaceScopeKey(session.scope))
      return fail("stale-request");
    if (!time.safeParse(now).success || now >= live.expiresAt) return fail("expired");
  }
  return success(request);
}

export function acceptWorkspaceReply(
  current: WorkspaceSession | null, sent: unknown, input: unknown,
): WorkspaceClientResult<Exclude<WorkspaceReply["result"], { method: "error" | "unsupported" }>> {
  if (!current) return fail("stale-connection");
  const request = WorkspaceRequestSchema.safeParse(sent);
  const reply = WorkspaceReplySchema.safeParse(input);
  if (!request.success || !reply.success) return fail("invalid-frame");
  const req = request.data;
  const mismatch = requestMismatch(current, req) ?? channelMismatch(current, reply.data);
  if (mismatch) return mismatch;
  if (reply.data.requestId !== req.requestId) return fail("stale-request");
  const body = reply.data.result;
  if (body.method === "error") return fail(body.code);
  if (body.method === "unsupported") {
    if ((req.method !== "read" && req.method !== "operate") || body.operation !== req.operation) return fail("invalid-frame");
    const { method: _, ...unsupported } = body;
    return { ...fail("unsupported"), unsupported };
  }
  if (body.method !== req.method) return fail("invalid-frame");
  if (body.method === "read" && req.method === "read" && body.operation !== req.operation) return fail("invalid-frame");
  if ("outcome" in body && body.outcome) {
    const asked = req.method === "operate" || (req.method === "status" && req.change);
    if (!asked || (body.state === "succeeded" ? body.outcome.error : body.state !== "failed")) return fail("invalid-frame");
  }
  if ("operationId" in body && "operationId" in req && body.operationId !== req.operationId)
    return fail("stale-request");
  if ("messages" in body && !body.messages.length && body.before !== null) return fail("invalid-frame");
  if (body.method === "history" && req.method === "history" &&
      (body.messages.length > req.limit || body.before === req.before))
    return fail("invalid-frame");
  if (body.method === "transcript" && req.method === "transcript") {
    const { messages, turnOpening, messageFeed, senders } = body.window;
    if (senders && req.scope.placement !== "cloud") return fail("invalid-frame");
    // Only a latest window can extend back to the start of a turn or carry the live feed cursor.
    if (req.beforeMsgId !== undefined && (turnOpening || messageFeed || messages.length > req.limit ||
        messages.some(row => row.msgId === req.beforeMsgId))) return fail("invalid-frame");
  }
  if (body.method === "snapshot" && workspaceScopeKey(body.cursor.scope) !== workspaceScopeKey(current.scope))
    return fail("scope-changed");
  if (body.method === "replay" && req.method === "replay") {
    if (body.events.length > req.limit || (!body.events.length && body.hasMore)) return fail("invalid-frame");
    if (body.streamId !== req.cursor.streamId ||
      body.events.some((entry, index) => entry.sequence !== req.cursor.sequence + index + 1))
      return fail("resync-required");
  }
  return success(body);
}

const reads = ["view", "history", "transcript", "snapshot", "replay", "pending", "status", "runtime"] as const;
type Method = typeof reads[number];
type Read = { [K in Method]: Omit<Extract<WorkspaceRequest, { method: K }>, keyof typeof envelope> }[Method] &
  { [K in keyof typeof envelope]?: never };
type Result = Extract<WorkspaceReply["result"], { method: Method }>;

export interface WorkspaceReader {
  readonly capabilities: readonly Method[];
  read(input: Read): Promise<WorkspaceClientResult<Result>>;
  close(): void;
}

/** One authenticated transport per attachment. Abort the attachment on suspension or loss of access. */
export async function openWorkspaceReader(
  transport: WorkspaceClientTransport, scope: WorkspaceScope, offer: readonly Method[], signal?: AbortSignal,
): Promise<WorkspaceClientResult<WorkspaceReader>> {
  let closed = false;
  const waiting = new Set<() => void>();
  function close() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", close);
    for (const cancel of waiting) cancel();
    waiting.clear();
    try { void Promise.resolve(transport.close()).catch(() => {}); } catch { /* The reader is already retired. */ }
  }
  function exchange(send: () => Promise<unknown>) {
    return new Promise<unknown>((resolve, reject) => {
      const cancel = () => resolve(undefined);
      waiting.add(cancel);
      send().then(resolve, reject).finally(() => waiting.delete(cancel));
    });
  }
  const stale = { ok: false, code: "stale-connection" } as const;
  function disconnected() {
    if (closed) return stale;
    close();
    return { ok: false, code: "offline" } as const;
  }

  if (signal?.aborted) {
    close();
    return stale;
  }
  const hello = WorkspaceHelloSchema.safeParse({
    protocol: WORKSPACE_CLIENT_PROTOCOL, versions: [version.value], connectionId: crypto.randomUUID(), scope, capabilities: offer,
  });
  if (!hello.success || !hello.data.capabilities.every(name => reads.some(method => method === name))) {
    close();
    return { ok: false, code: "invalid-frame" };
  }
  signal?.addEventListener("abort", close, { once: true });
  let response: unknown;
  try { response = await exchange(() => transport.connect(structuredClone(hello.data))); }
  catch { return disconnected(); }
  const session = acceptWorkspaceSession(closed ? null : hello.data, response);
  if (!session.ok) {
    close();
    return session;
  }
  const current = session.value;
  const capabilities = Object.freeze(reads.filter(method => current.capabilities.includes(method)));
  return { ok: true, value: {
    capabilities, close,
    async read(input) {
      if (closed) return stale;
      if (!input || typeof input !== "object" || "scope" in input || "connectionId" in input || "requestId" in input)
        return { ok: false, code: "invalid-frame" };
      const checked = checkWorkspaceRequest(current, {
        ...input, scope: current.scope, connectionId: current.connectionId, requestId: crypto.randomUUID(),
      }, Date.now());
      if (!checked.ok) return checked;
      let reply: unknown;
      try { reply = await exchange(() => transport.request(structuredClone(checked.value))); }
      catch { return disconnected(); }
      const accepted = acceptWorkspaceReply(closed ? null : current, checked.value, reply);
      if (!accepted.ok) {
        if (["scope-changed", "stale-connection", "revoked", "expired", "offline"].includes(accepted.code)) close();
        return accepted;
      }
      const result = accepted.value;
      if (result.method === "answer" || result.method === "prompt" || result.method === "read" || result.method === "operate") return { ok: false, code: "unsupported" };
      return { ok: true, value: result };
    },
  } };
}
