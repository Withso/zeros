import {
  cloudWorkspaceKey,
  parseCloudScopedId,
  parseCloudWorkspaceKey,
} from "../platform/bridge/cloud-workspace-key";

import { isRemoteDestinationValue, parseRemoteScopedId, remoteTargetForValue, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

/** Select open transcripts for a database message-change notification. */
export function chatChangeTargets(
  message: {
    type?: string;
    kinds?: unknown;
    chatIds?: unknown;
    cloudWorkspace?: unknown;
    workspaceId?: unknown;
  },
  openChatIds: readonly string[],
): readonly string[] {
  const kinds = Array.isArray(message.kinds) ? message.kinds : [];
  if (!kinds.includes("messages")) return [];
  const ids = Array.isArray(message.chatIds) ? message.chatIds : [];
  const open = new Set(openChatIds);
  try {
    const remote = remoteTargetForValue(message.workspaceId);
    if (remote) {
      const workspace = remoteWorkspaceKey(remote);
      return [...new Set(ids.length ? ids : openChatIds)].filter((id): id is string => {
        const chat = typeof id === "string" && open.has(id) ? parseRemoteScopedId(id) : null;
        return !!chat && remoteWorkspaceKey(chat) === workspace;
      });
    }
    const owner = parseCloudWorkspaceKey(
      message.cloudWorkspace ?? message.workspaceId,
    );
    // A malformed cloud envelope cannot become a Local/global notification.
    if (message.cloudWorkspace !== undefined && !owner) return [];
    const key = owner ? cloudWorkspaceKey(owner) : null;
    return [...new Set(ids.length ? ids : openChatIds)].filter(
      (id): id is string => {
        if (typeof id !== "string" || !open.has(id) || isRemoteDestinationValue(id)) return false;
        const chat = parseCloudScopedId(id);
        return (chat ? cloudWorkspaceKey(chat) : null) === key;
      },
    );
  } catch {
    return [];
  }
}
