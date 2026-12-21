import {
  acceptWorkspaceReply, checkWorkspaceRequest, negotiateWorkspaceSession, workspaceScopeKey,
  type WorkspaceCapability, type WorkspaceClientResult, type WorkspaceClientTransport, type WorkspaceRequest, type WorkspaceScope, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";
import { cloudRequestTarget, type WireRecord } from "./cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey } from "./cloud-workspace-key";
import { remoteRouter } from "./remote-router";
import { runtimeExecutionKey } from "./runtime-client";
import type { WorkspaceRuntimeClient } from "./workspace-runtime-client";

/** The existing transcript page budget: a page can carry megabytes of tool payloads. */
const TRANSCRIPT_TIMEOUT_MS = 60_000;

export interface TranscriptAttachmentOptions {
  /** The existing desktop client. Its Local, Cloud direct and Cloud mirror routing stay unchanged. */
  client: WorkspaceRuntimeClient;
  /** The live, authoritative scope, or null once access ends. Requests and replies never supply identity. */
  scope: () => WorkspaceScope | null;
  /** The attachment's lifetime. Aborting it drops every reply still in flight. */
  signal: AbortSignal;
}

type Refusal = Extract<WorkspaceClientResult<never>, { ok: false }>["code"];

function sameScope(live: WorkspaceScope | null, expected: WorkspaceScope): boolean {
  try { return !!live && workspaceScopeKey(live) === workspaceScopeKey(expected); }
  catch { return false; }
}

/** Remote hosts and a Local scope over a non-Local runtime are not offered, so a reader refuses them before sending. */
function offered(client: WorkspaceRuntimeClient, scope: WorkspaceScope): WorkspaceCapability[] {
  if (scope.placement === "cloud") return ["transcript"];
  return scope.placement === "local" && client.executionIdentity.kind === "local" ? ["transcript"] : [];
}

/** The existing route for this scope's conversation, or null when the client would send it anywhere else. */
function route(client: WorkspaceRuntimeClient, scope: WorkspaceScope, request: Extract<WorkspaceRequest, { method: "transcript" }>) {
  if (scope.placement === "remote") return null;
  // A Cloud owner ID is its organization, Personal included; the worker's native chat ID is scoped to it exactly as other callers do.
  const target = scope.placement === "cloud" ? { organizationId: scope.ownerId, workspaceId: scope.workspaceId } : null;
  const execution = runtimeExecutionKey(client.executionIdentity);
  try {
    const chatId = target ? cloudScopedId(target, scope.chatId) : scope.chatId;
    const wire: WireRecord = request.beforeMsgId === undefined
      ? { type: "WORKSPACE_REQUEST", op: "messages.window", params: { chatId, limit: request.limit } }
      : { type: "WORKSPACE_REQUEST", op: "messages.windowOlder", params: { chatId, beforeMsgId: request.beforeMsgId, limit: request.limit } };
    // The client routes by identity values; refuse unless that routing reaches exactly this scope's destination.
    if (remoteRouter()?.claims(wire)) return null;
    const routed = cloudRequestTarget(wire);
    if (target ? !routed || cloudWorkspaceKey(routed) !== cloudWorkspaceKey(target)
      : routed || client.executionIdentity.kind !== "local") return null;
    // A Local reply is only Local while the client still runs the Local engine it was sent to.
    const current = () => !!target || runtimeExecutionKey(client.executionIdentity) === execution;
    return { wire, current };
  } catch { return null; }
}

function settled<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise(resolve => {
    const stop = () => resolve(undefined);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, () => resolve(undefined)).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** An opt-in transcript transport over the existing client for Local and managed Cloud conversations. Rows, payloads,
 * openings, replacement state and feed cursors pass through unchanged, or the read is refused. */
export function transcriptAttachment({ client, scope, signal }: TranscriptAttachmentOptions): WorkspaceClientTransport {
  const lifetime = new AbortController();
  const end = () => lifetime.abort();
  if (signal.aborted) end();
  else signal.addEventListener("abort", end, { once: true });
  let session: WorkspaceSession | null = null;

  return {
    async connect(hello) {
      if (lifetime.signal.aborted) throw new Error("The transcript attachment has ended.");
      const live = scope();
      if (!live) throw new Error("Workspace access is unavailable.");
      const negotiated = negotiateWorkspaceSession(hello, live, offered(client, live));
      session = negotiated.ok ? negotiated.value : null;
      // A refused negotiation is not a session; the reader rejects it without sending a request.
      return negotiated.ok ? negotiated.value : negotiated;
    },

    async request(input) {
      const refuse = (code: Refusal) =>
        ({ scope: input.scope, connectionId: input.connectionId, requestId: input.requestId, result: { method: "error", code } });
      const sent = session;
      if (!sent || lifetime.signal.aborted) return refuse("stale-connection");
      const checked = checkWorkspaceRequest(sent, input, Date.now());
      if (!checked.ok) return refuse(checked.code);
      const request = checked.value;
      if (request.method !== "transcript") return refuse("unsupported");
      if (!sameScope(scope(), sent.scope)) return refuse("scope-changed");
      const destination = route(client, sent.scope, request);
      if (!destination) return refuse("unsupported");
      const response = await settled(client.request(destination.wire as Parameters<WorkspaceRuntimeClient["request"]>[0],
        { timeoutMs: TRANSCRIPT_TIMEOUT_MS, signal: lifetime.signal }), lifetime.signal);
      // A late reply after the attachment ended, reconnected, or lost its scope or Local runtime is dropped.
      if (lifetime.signal.aborted || session !== sent) return refuse("stale-connection");
      if (!sameScope(scope(), sent.scope) || !destination.current()) return refuse("scope-changed");
      if (!response || response.type !== "WORKSPACE_RESPONSE") return refuse("unavailable");
      const reply = { scope: request.scope, connectionId: request.connectionId, requestId: request.requestId,
        result: { method: "transcript", window: (response as unknown as WireRecord).result } };
      // Anything the shared window cannot carry exactly (sender attribution, other fields, oversized rows) is refused, not trimmed.
      return acceptWorkspaceReply(sent, request, reply).ok ? reply : refuse("unsupported");
    },

    close() {
      session = null;
      signal.removeEventListener("abort", end);
      end();
    },
  };
}
