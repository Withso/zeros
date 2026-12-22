import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteTargetForValue, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge, type RemoteChatView } from "../../platform/bridge/remote-host-bridge";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { REMOTE_UNAVAILABLE_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { toast } from "../../shared/ui/primitives/elements";
import { openShellWorkspace } from "../../shell/shell-tabs-actions";
import { clearTerminalFolders } from "../../shell/terminal/terminal-store";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { forgetRemoteProject, openRemoteWorkspaceKeys, publishRemoteProject } from "../../state/remote-workspace-catalog";
import { forgetRemoteWorkspaceRow, publishRemoteWorkspaceRow } from "../../state/use-projects";
import { useWorkspaceStore, type ChatThread } from "../../state/store";
import { useSessionsStore } from "../agent/sessions-store";
import { isInternalFeatureActive } from "../settings/internal-features";

const chatThread = (folder: string, chat: RemoteChatView): ChatThread => ({
  id: chat.key, folder, agentId: chat.agentId, agentName: null, model: null, effort: "medium", permissionMode: "auto",
  title: chat.title ?? "", createdAt: chat.updatedAt, updatedAt: chat.updatedAt,
});

/**
 * Opens a paired computer's workspace, or one of its chats, in the ordinary
 * panels. The sidebar and an in-app link both come here with the workspace's
 * key or the chat's id. It never connects: only the person's own Connect does.
 */
export async function openRemoteWorkspace(destination: string): Promise<boolean> {
  const refuse = (message: string) => {
    toast.info(message);
    return false;
  };
  const bridge = isInternalFeatureActive("remoteWorkspaces") ? activeRemoteHostBridge() : null;
  if (!bridge) return refuse(REMOTE_UNAVAILABLE_MESSAGE);
  let key: string, chatId: string | null;
  try {
    const target = remoteTargetForValue(destination);
    if (!target || parseRemoteWorkspaceKey(destination)?.relativePath) return refuse("That chat or workspace couldn't be found.");
    key = remoteWorkspaceKey(target);
    chatId = parseRemoteScopedId(destination) ? destination : null;
  } catch {
    return refuse("That chat or workspace couldn't be found.");
  }
  if (!bridge.connected(key)) return refuse("Connect to that computer first.");
  const { navigationVersion } = useWorkspaceStore.getState();
  let row, chats;
  try {
    [row, chats] = await Promise.all([bridge.workspace(key), bridge.chats(key)]);
  } catch {
    return refuse(bridge.connected(key) ? "Couldn't open that workspace." : "Connect to that computer first.");
  }
  const { dispatch, navigationVersion: now } = useWorkspaceStore.getState();
  // The person went somewhere else meanwhile, or the feature went off.
  if (now !== navigationVersion || activeRemoteHostBridge() !== bridge) return false;
  if (chatId && !chats.some(chat => chat.key === chatId)) return refuse("That chat or workspace couldn't be found.");
  publishRemoteProject(key, row.repository.name);
  publishRemoteWorkspaceRow(remoteWorkspaceRow({ hostId: row.hostId, workspaceId: row.workspaceId }, row));
  dispatch({ type: "MERGE_CHATS", chats: chats.map(chat => chatThread(key, chat)) });
  if (!openShellWorkspace({ id: key, path: key, repoRoot: key })) return false;
  if (chatId) dispatch({ type: "SET_ACTIVE_CHAT", id: chatId });
  return true;
}

/** Removes from the window what it holds of remote workspaces it may no longer show. */
export function forgetRemoteWorkspaces(keeps: (workspace: RemoteWorkspaceTarget) => boolean = () => false): void {
  const folders = openRemoteWorkspaceKeys().filter(key => !keeps(parseRemoteWorkspaceKey(key)!));
  if (!folders.length) return;
  const { chats, dispatch } = useWorkspaceStore.getState();
  for (const chat of chats) if (isRemoteDestinationValue(chat.folder) && folders.includes(chat.folder)) useSessionsStore.getState().removeSession(chat.id);
  for (const folder of folders) {
    forgetRemoteProject(folder);
    forgetRemoteWorkspaceRow(folder);
  }
  clearTerminalFolders(folders);
  dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders });
}
