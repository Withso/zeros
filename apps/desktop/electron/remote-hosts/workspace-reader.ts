import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";
import {
  checkWorkspaceRequest, negotiateWorkspaceSession, openWorkspaceReader,
  type WorkspaceReply, type WorkspaceSession,
} from "@zeros/protocol/workspace-client";
import type { RemoteCallResult, RemoteHostPrompt, RemoteScope } from "./controller";

interface ChatReads {
  current(): RemoteScope | undefined;
  confirm(): Promise<boolean>;
  pending(): Promise<RemoteCallResult>;
  stillPending(prompt: RemoteHostPrompt): boolean;
  agents?: () => Promise<RemoteCallResult>;
  now(): number;
}

export async function openHostReader(scope: RemoteScope, reads: ChatReads) {
  let session: WorkspaceSession | undefined;
  const capabilities = reads.agents ? ["pending", "runtime"] as const : ["pending"] as const;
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
      const { method } = checked.value;
      const result = method === "pending" ? await reads.pending() : method === "runtime" ? await reads.agents?.() : undefined;
      // Both existing reads are host-wide. Recheck the exact chat after the host finishes.
      if (!session || !reads.current() || !await reads.confirm() || !session || !reads.current()) return changed();
      if (!result?.ok) return reply({ method: "error", code: "unavailable" });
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
