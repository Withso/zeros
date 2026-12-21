import {
  acceptWorkspaceReply, checkWorkspaceRequest, negotiateWorkspaceSession, workspaceScopeKey,
  type WorkspaceCapability, type WorkspaceClientResult, type WorkspaceClientTransport, type WorkspaceRequest, type WorkspaceScope, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";
import { cloudRequestTarget, type WireRecord } from "./cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey } from "./cloud-workspace-key";
import { remoteRouter } from "./remote-router";
import { runtimeExecutionKey } from "./runtime-client";
import type { WorkspaceRuntimeClient } from "./workspace-runtime-client";

const TRANSCRIPT_TIMEOUT_MS = 60_000;

export interface TranscriptAttachmentOptions {
  client: WorkspaceRuntimeClient;
  /** Includes current chat membership. The Local engine can look up a transcript using only its chat ID. */
  scope: () => WorkspaceScope | null;
  signal: AbortSignal;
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

function attachmentKey(client: WorkspaceRuntimeClient, scope: WorkspaceScope): string {
  if (scope.placement === "cloud") {
    const key = cloudWorkspaceKey({ organizationId: scope.ownerId, workspaceId: scope.workspaceId });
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

export function transcriptAttachment({ client, scope, signal }: TranscriptAttachmentOptions): WorkspaceClientTransport {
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
      const key = attachmentKey(client, live);
      const current = () => !lifetime.signal.aborted && session?.accepted === accepted &&
        sameScope(scope(), accepted.scope) && attachmentKey(client, accepted.scope) === key;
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
      const response = await settled(client.request(wire as Parameters<WorkspaceRuntimeClient["request"]>[0],
        { timeoutMs: TRANSCRIPT_TIMEOUT_MS, signal: lifetime.signal,
          ...(sent.accepted.scope.placement === "cloud" ? { historyCurrent: sent.current } : {}) }), lifetime.signal);
      if (lifetime.signal.aborted || session !== sent) return refuse("stale-connection");
      if (!sent.current()) return refuse("scope-changed");
      const body = response as unknown as WireRecord | undefined;
      if (body?.type !== "WORKSPACE_RESPONSE" || body.op !== wire.op || body.error) return refuse("unavailable");
      const reply = { scope: request.scope, connectionId: request.connectionId, requestId: request.requestId,
        result: { method: "transcript", window: body.result } };
      return acceptWorkspaceReply(sent.accepted, request, reply).ok ? reply : refuse("unsupported");
    },

    close() {
      session = null;
      signal.removeEventListener("abort", end);
      end();
    },
  };
}
