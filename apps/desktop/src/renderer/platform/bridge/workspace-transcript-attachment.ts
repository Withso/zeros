import {
  acceptWorkspaceReply, checkWorkspaceRequest, negotiateWorkspaceSession, openWorkspaceReader, WorkspaceScopeSchema, workspaceScopeKey,
  type WorkspaceCapability, type WorkspaceClientResult, type WorkspaceClientTransport, type WorkspaceRequest, type WorkspaceScope, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";
import { cloudRequestTarget, type WireRecord } from "./cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, parseCloudScopedId } from "./cloud-workspace-key";
import { remoteRouter } from "./remote-router";
import { runtimeExecutionKey } from "./runtime-client";
import type { WorkspaceRuntimeClient } from "./workspace-runtime-client";

const TRANSCRIPT_TIMEOUT_MS = 60_000;

export interface TranscriptAuthority {
  /** Includes current chat membership. The Local engine can look up a transcript using only its chat ID. */
  scope: () => WorkspaceScope | null;
  signal: AbortSignal;
}

export interface TranscriptAttachmentOptions extends TranscriptAuthority {
  client: WorkspaceRuntimeClient;
  timeoutMs?: number;
  probe?: boolean;
  localToolId?: string;
  historyPayloads?: Map<string, string>;
  onSource?: (source: "worker" | "control-plane" | undefined) => void;
}

type Refusal = Extract<WorkspaceClientResult<never>, { ok: false }>["code"];

function sameScope(live: WorkspaceScope | null, expected: WorkspaceScope): boolean {
  try { return !!live && workspaceScopeKey(live) === workspaceScopeKey(expected); }
  catch { return false; }
}

function offered(client: WorkspaceRuntimeClient, scope: WorkspaceScope): WorkspaceCapability[] {
  if (scope.placement === "cloud") return client.supportsPassiveHistory ? ["transcript"] : [];
  return scope.placement === "local" && client.executionIdentity.kind === "local" ? ["transcript"] : [];
}

function attachmentKey(client: WorkspaceRuntimeClient, key?: string): string {
  if (key) {
    return JSON.stringify([client.workspaceExecutionKey(key), client.workspaceAccessKey(key)]);
  }
  return JSON.stringify([runtimeExecutionKey(client.executionIdentity), client.engineInstanceRevision]);
}

function route(client: WorkspaceRuntimeClient, scope: WorkspaceScope, request: Extract<WorkspaceRequest, { method: "transcript" }>) {
  if (scope.placement === "remote") return null;
  // Personal Cloud also uses an organization ID.
  const target = scope.placement === "cloud" ? { organizationId: scope.ownerId, workspaceId: scope.workspaceId } : null;
  try {
    const chatId = target ? cloudScopedId(target, scope.chatId) : scope.chatId;
    const wire: WireRecord = request.beforeMsgId === undefined
      ? { type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId, limit: request.limit } }
      : { type: "WORKSPACE_REQUEST", op: "messages.windowOlder", params: { chatId, beforeMsgId: request.beforeMsgId, limit: request.limit } };
    if (remoteRouter()?.claims(wire)) return null;
    const routed = cloudRequestTarget(wire);
    if (target ? !routed || cloudWorkspaceKey(routed) !== cloudWorkspaceKey(target)
      : routed || client.executionIdentity.kind !== "local") return null;
    return wire;
  } catch { return null; }
}

function settled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise(resolve => {
    const stop = () => resolve(undefined);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, () => resolve(undefined)).finally(() => signal.removeEventListener("abort", stop));
  });
}

export function transcriptAttachment({ client, scope, signal, timeoutMs = TRANSCRIPT_TIMEOUT_MS, onSource, historyPayloads, probe, localToolId }: TranscriptAttachmentOptions): WorkspaceClientTransport {
  const lifetime = new AbortController();
  const end = () => lifetime.abort();
  if (signal.aborted) end();
  else signal.addEventListener("abort", end, { once: true });
  let session: { accepted: WorkspaceSession; current: () => boolean } | null = null;

  return {
    async connect(hello) {
      if (lifetime.signal.aborted) throw new Error("The transcript attachment has ended.");
      const live = scope();
      if (!live) throw new Error("Workspace access is unavailable.");
      const negotiated = negotiateWorkspaceSession(hello, live, offered(client, live));
      if (!negotiated.ok) { session = null; return negotiated; }
      const accepted = negotiated.value;
      const folder = live.placement === "cloud" ? cloudWorkspaceKey({ organizationId: live.ownerId, workspaceId: live.workspaceId }) : undefined;
      const key = attachmentKey(client, folder);
      const current = () => !lifetime.signal.aborted && session?.accepted === accepted &&
        sameScope(scope(), accepted.scope) && attachmentKey(client, folder) === key;
      session = { accepted, current };
      return accepted;
    },

    async request(input) {
      const refuse = (code: Refusal) =>
        ({ scope: input.scope, connectionId: input.connectionId, requestId: input.requestId, result: { method: "error", code } });
      const sent = session;
      if (!sent || lifetime.signal.aborted) return refuse("stale-connection");
      const checked = checkWorkspaceRequest(sent.accepted, input, Date.now());
      if (!checked.ok) return refuse(checked.code);
      const request = checked.value;
      if (request.method !== "transcript") return refuse("unsupported");
      if (!sent.current()) return refuse("scope-changed");
      const wire = route(client, sent.accepted.scope, request);
      if (!wire) return refuse("unsupported");
      if (probe && sent.accepted.scope.placement === "local" && wire.op === "messages.windowOlder")
        wire.params = { ...(wire.params as WireRecord), probe: true };
      if (localToolId && sent.accepted.scope.placement === "local" && wire.op === "messages.window")
        wire.params = { ...(wire.params as WireRecord), localToolId };
      const response = await settled(client.request(wire as Parameters<WorkspaceRuntimeClient["request"]>[0],
        { timeoutMs, signal: lifetime.signal, historyCurrent: sent.current, historyPayloads, historyScope: workspaceScopeKey(sent.accepted.scope) }), lifetime.signal);
      if (lifetime.signal.aborted || session !== sent) return refuse("stale-connection");
      if (!sent.current()) return refuse("scope-changed");
      const body = response as unknown as WireRecord | undefined;
      if (body?.type !== "WORKSPACE_RESPONSE" || body.op !== wire.op || body.error) return refuse("unavailable");
      const reply = { scope: request.scope, connectionId: request.connectionId, requestId: request.requestId,
        result: { method: "transcript", window: body.result } };
      if (!acceptWorkspaceReply(sent.accepted, request, reply).ok) return refuse("unsupported");
      if (sent.accepted.scope.placement === "cloud") onSource?.(client.historySource(body.result as object));
      return reply;
    },

    close() {
      session = null;
      signal.removeEventListener("abort", end);
      end();
    },
  };
}

type NativePageOptions = { timeoutMs: number; signal: AbortSignal; historyCurrent: () => boolean; historyScope?: string };
type PageSource = "worker" | "control-plane";

export async function readDesktopTranscript<T>(
  client: WorkspaceRuntimeClient, chatId: string, limit: number, cursor: { before?: number; beforeMsgId?: string; probe?: true; localToolId?: string },
  timeoutMs: number, native: (options: NativePageOptions) => Promise<T>, cancelled?: AbortSignal,
) {
  const target = parseCloudScopedId(chatId);
  const folder = target ? cloudWorkspaceKey(target) : undefined;
  const execution = attachmentKey(client, folder);
  const access = client.transcriptAccess(chatId);
  const authority = access.authority === "legacy" ? undefined : access.authority;
  const lifetime = authority ? AbortSignal.any([access.signal, authority.signal]) : access.signal;
  const signal = cancelled ? AbortSignal.any([lifetime, cancelled]) : lifetime;
  signal.throwIfAborted();
  const scope = authority ? WorkspaceScopeSchema.safeParse(authority.scope()).data : undefined;
  if (authority && !scope) throw new Error("Transcript scope is unavailable");
  if (scope) {
    if (scope.placement === "remote") throw new Error("Transcript destination changed");
    const expected = scope.placement === "local" ? scope.chatId :
      cloudScopedId({ organizationId: scope.ownerId, workspaceId: scope.workspaceId }, scope.chatId);
    const supported = scope.placement === "local" ? client.executionIdentity.kind === "local" : client.supportsPassiveHistory;
    if (!supported || expected !== chatId) throw new Error("Transcript destination changed");
  }
  const identity = scope && workspaceScopeKey(scope);
  const current = () => !signal.aborted && attachmentKey(client, folder) === execution &&
    (!authority || (!!scope && sameScope(authority.scope(), scope)));

  // Older clients and timestamp pages stay on the native request. A refused portable read is never retried there.
  if (!authority || !scope || cursor.before !== undefined || !Number.isInteger(limit) || limit < 1 || limit > 1000 ||
      (cursor.beforeMsgId !== undefined && (!cursor.beforeMsgId || cursor.beforeMsgId.length > 256))) {
    const window = await native({ timeoutMs, signal, historyCurrent: current, historyScope: identity });
    if (!current()) throw new Error("Transcript access changed");
    return { window, source: undefined };
  }

  let source: PageSource | undefined;
  const read = async () => {
    // Keep independently framed Local payloads outside the portable wire
    // envelope. Restore them only after the reader accepts the page and IDs.
    const historyPayloads = target ? undefined : new Map<string, string>();
    const transport = transcriptAttachment({ client, scope: authority.scope, signal, timeoutMs, historyPayloads, probe: cursor.probe, localToolId: cursor.localToolId, onSource: value => { source = value; } });
    const opened = await openWorkspaceReader(transport, scope, ["transcript"], signal);
    if (!opened.ok) throw new Error("Transcript connection unavailable: " + opened.code);
    try {
      const reply = await opened.value.read({ method: "transcript", limit, beforeMsgId: cursor.beforeMsgId });
      if (!reply.ok) throw new Error("Transcript read failed: " + reply.code);
      if (reply.value.method !== "transcript") throw new Error("Unexpected transcript response");
      const page = reply.value.window;
      if (historyPayloads?.size) {
        const restore = (row: (typeof page.messages)[number]) => {
          const payload = historyPayloads.get(row.msgId);
          if (payload !== undefined) row.payload = payload;
        };
        page.messages.forEach(restore);
        if (page.turnOpening) restore(page.turnOpening);
      }
      return page;
    } finally {
      opened.value.close();
    }
  };
  // The live tool queue owns cancellation and coalescing per result.
  const window = target || cursor.localToolId ? await read() : await client.localTranscriptPage(
    JSON.stringify([identity, execution, limit, cursor.beforeMsgId, timeoutMs, cursor.probe]), authority.signal, read);
  if (!current()) throw new Error("Transcript access changed");
  return { window, source };
}
