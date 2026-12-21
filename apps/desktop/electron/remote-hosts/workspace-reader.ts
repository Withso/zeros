import { remoteTranscriptPrefix, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import {
  checkWorkspaceRequest, negotiateWorkspaceSession, openWorkspaceReader,
  type WorkspaceReply, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";
import type { RemoteCallResult, RemoteHostPrompt, RemoteScope } from "./controller";
import type { HostTranscriptWindow } from "../../src/engine/host/transcript";
import { TRANSCRIPT_WINDOW_LIMIT } from "../../src/engine/host/operation-params";

interface ChatReads {
  current(): RemoteScope | undefined;
  confirm(): Promise<boolean>;
  transcript?(page: { limit: number; before?: number }): Promise<RemoteCallResult>;
  pending?(): Promise<RemoteCallResult>;
  stillPending(prompt: RemoteHostPrompt): boolean;
  agents?: () => Promise<RemoteCallResult>;
  now(): number;
}

export async function openHostReader(scope: RemoteScope, reads: ChatReads) {
  let session: WorkspaceSession | undefined;
  const capabilities: ("pending" | "runtime" | "transcript")[] = [];
  if (reads.transcript) capabilities.push("transcript");
  if (reads.pending) capabilities.push("pending");
  if (reads.agents) capabilities.push("runtime");
  const prefix = remoteTranscriptPrefix(scope.hostId, scope.workspaceId, scope.bindingGeneration, scope.chatId);
  const opened = await openWorkspaceReader({
    async connect(offer) {
      const live = reads.current();
      if (!live) return null;
      const accepted = negotiateWorkspaceSession(offer, live, capabilities);
      if (!accepted.ok) return null;
      session = accepted.value;
      return session;
    },
    async request(input) {
      const reply = (result: WorkspaceReply["result"]): WorkspaceReply => ({
        scope, connectionId: input.connectionId, requestId: input.requestId, result,
      });
      const changed = () => reply({ method: "error", code: "scope-changed" });
      if (!session || !reads.current()) return changed();
      const checked = checkWorkspaceRequest(session, input, reads.now());
      if (!checked.ok) return reply({ method: "error", code: checked.code });
      const request = checked.value;
      const { method } = request;
      let result: RemoteCallResult | undefined;
      let before: number | undefined;
      if (request.method === "transcript") {
        if (request.beforeMsgId !== undefined) {
          before = Number(request.beforeMsgId.slice(prefix.length));
          if (!Number.isSafeInteger(before) || before <= 0 || request.beforeMsgId !== prefix + before)
            return reply({ method: "error", code: "invalid-frame" });
        }
        result = await reads.transcript?.({ limit: Math.min(request.limit, TRANSCRIPT_WINDOW_LIMIT), ...(before !== undefined && { before }) });
      } else if (method === "pending") result = await reads.pending?.();
      else if (method === "runtime") result = await reads.agents?.();
      // Membership and the host binding can change while the read is in flight.
      if (!session || !reads.current() || !await reads.confirm() || !session || !reads.current()) return changed();
      if (!result?.ok) return reply({ method: "error", code: "unavailable" });
      if (request.method === "transcript") {
        const window = result.result as HostTranscriptWindow & { chatId: string; unrecorded?: number };
        if (window.chatId !== scope.chatId) return changed();
        if (window.unrecorded || (window.hasOlder && !window.entries.length))
          return reply({ method: "error", code: "resync-required" });
        if (window.entries.length > Math.min(request.limit, TRANSCRIPT_WINDOW_LIMIT) || window.entries.some((entry, index) =>
          entry.seq <= (window.entries[index - 1]?.seq ?? 0) || (before !== undefined && entry.seq >= before)))
          return reply({ method: "error", code: "invalid-frame" });
        return reply({ method: "transcript", window: { messages: window.entries.map(entry => ({
          msgId: prefix + entry.seq, kind: entry.kind, createdAt: entry.recordedAt, payload: JSON.stringify(entry),
        })) } });
      }
      if (method === "pending") {
        const { requests } = result.result as { requests: RemoteHostPrompt[] };
        const now = reads.now();
        const permissions = requests
          .filter(p => p.kind === "permission" && p.workspaceId === scope.workspaceId && p.chatId === scope.chatId &&
            p.expiresAt > now && reads.stillPending(p))
          .map(({ requestId, turnId, resolverEpoch, expiresAt }) => ({ permissionId: requestId, turnId, resolverEpoch, expiresAt }));
        return reply({ method, permissions });
      }
      const { agents } = result.result as RemoteAgentsList;
      return reply({ method: "runtime", providers: agents.map(agent => ({ agent, setup: [], logins: [] })) });
    },
    close() { session = undefined; },
  }, scope, capabilities);
  return opened.ok ? opened.value : null;
}
