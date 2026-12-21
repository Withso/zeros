import { LOCAL_WORKSPACE_LINK_OWNER } from "@zeros/protocol/local-orchestration";
import type { WorkspaceScope } from "@zeros/protocol/workspace-client";
import type { TaskDestination } from "@zeros/protocol/workspace-tools";
import type { ChatRow } from "../db/chats";
import { localPayloadHash } from "../db/local-orchestration";
import type { LocalWorkspaceOwner } from "./types";

type LocalScope = Extract<WorkspaceScope, { placement: "local" }>;

const digest = (kind: string, value: unknown) => localPayloadHash(`delegation.${kind}`, value);

/** Local orchestration serves Local Personal only, which has no account,
 * device or profile registry. The engine run stands for this device and
 * profile; a restart ends every turn that could hold its tasks. */
export function localTaskScope(engineId: string, chat: ChatRow, owner: LocalWorkspaceOwner, access: unknown): LocalScope {
  const repository = digest("repository", owner.repoRoot);
  return {
    placement: "local", accountId: null, deviceId: engineId, profileId: engineId,
    owner: "personal", ownerId: LOCAL_WORKSPACE_LINK_OWNER, projectId: repository, repositoryId: repository,
    workspaceId: digest("workspace", owner.id), chatId: digest("chat", chat.id), accessRevision: digest("access", access),
  };
}

/** Existing Local authority: a visible session is always reachable from a
 * caller that may act, and runs on this device's own provider sign-in. */
export function localTaskDestination(
  engineId: string, connectionId: string, chat: ChatRow, owner: LocalWorkspaceOwner, visibleAs: string, stopped: boolean,
): TaskDestination {
  const scope = localTaskScope(engineId, chat, owner, [chat.archived, stopped]);
  return {
    session: { protocol: "zeros.workspace", version: 1, scope, connectionId, capabilities: ["prompt", "status"] },
    sessionKey: chat.id, workspaceOwner: LOCAL_WORKSPACE_LINK_OWNER, providerOwner: LOCAL_WORKSPACE_LINK_OWNER,
    providerRevision: digest("provider", chat.agentId), policyRevision: digest("policy", visibleAs),
    approvedProjects: [scope.projectId], policy: "always",
  };
}

export function localPromptState({ delivery }: { delivery: string }) {
  if (delivery === "delivered" || delivery === "new_turn") return "succeeded";
  return delivery === "starting" || delivery === "pending" ? "accepted" : "unknown";
}
