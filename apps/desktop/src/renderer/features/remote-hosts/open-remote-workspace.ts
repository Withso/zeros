import { parseRemoteScopedId, parseRemoteWorkspaceKey, remoteTargetForValue, remoteWorkspaceKey, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { activeRemoteHostBridge, type RemoteChatView, type RemoteHostBridge, type RemoteWorkspaceView } from "../../platform/bridge/remote-host-bridge";
import { remoteWorkspaceRow } from "../../platform/bridge/remote-panel-requests";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { REMOTE_UNAVAILABLE_MESSAGE, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { toast } from "../../shared/ui/primitives/elements";
import { closeShellTabsForWorkspace, openShellWorkspace } from "../../shell/shell-tabs-actions";
import { rewriteSavedShellTabs } from "../../shell/shell-tabs-storage";
import { clearTerminalFolders } from "../../shell/terminal/terminal-store";
import { clearChatPaneFolders } from "../../state/chat-panes-store";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { isNewRemoteChat } from "../../state/remote-new-chats";
import { forgetRemoteProject, openRemoteWorkspaceKeys, publishRemoteProject, rememberRemotePlaces, remoteProjectForFolder, restoredRemoteChats, setRemoteChatsKnown } from "../../state/remote-workspace-catalog";
import { forgetRemoteWorkspaceRow, publishRemoteWorkspaceRow } from "../../state/use-projects";
import { useWorkspaceStore, type ChatThread } from "../../state/store";
import { forgetRemoteUnread } from "../agent/chat-unread";
import { useSessionsStore } from "../agent/sessions-store";
import { isInternalFeatureActive } from "../settings/internal-features";

export const remoteChatThread = (folder: string, chat: RemoteChatView): ChatThread => ({
  id: chat.key, folder, agentId: chat.agentId, agentName: null, model: null, effort: "medium", permissionMode: "auto",
  title: chat.title ?? "", createdAt: chat.updatedAt, updatedAt: chat.updatedAt,
});

/**
 * Opens a paired computer's workspace, or one of its chats, in the ordinary
 * panels. The sidebar and an in-app link both come here with the workspace's
 * key or the chat's id. It never connects. Without a connection it opens what
 * this device kept of the workspace.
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
  const { navigationVersion } = useWorkspaceStore.getState();
  if (!bridge.connected(key)) {
    if (!openRemoteWorkspaceKeys().includes(key)) {
      const { hostId } = parseRemoteWorkspaceKey(key)!;
      if (bridge.host(hostId)?.expired) return refuse(REMOTE_AUTHORITY_REFUSALS["directory-expired"]);
      const listed = () => bridge.rows.view().find(row => row.key === key);
      if (!listed()) await bridge.rows.refreshSaved();
      if (moved(bridge, navigationVersion)) return false;
      const row = listed();
      if (!row || (chatId && !row.saved.length)) return refuse("Connect to that computer first.");
      if (chatId && !row.saved.some(chat => chat.key === chatId)) return refuse("That chat or workspace couldn't be found.");
      publish(row, row.saved);
      setRemoteChatsKnown(key, row.saved.length > 0);
      unconfirmed.add(key);
    } else if (chatId && !useWorkspaceStore.getState().chats.some(chat => chat.id === chatId)) return refuse("That chat or workspace couldn't be found.");
    return show(key, chatId);
  }
  let row, chats;
  try {
    [row, chats] = await Promise.all([bridge.workspace(key), bridge.chats(key)]);
  } catch {
    return refuse(bridge.connected(key) ? "Couldn't open that workspace." : "Connect to that computer first.");
  }
  if (moved(bridge, navigationVersion)) return false;
  if (chatId && !chats.some(chat => chat.key === chatId)) return refuse("That chat or workspace couldn't be found.");
  known(row, chats);
  return show(key, chatId);
}

function known(row: RemoteWorkspaceView, chats: readonly RemoteChatView[]): void {
  publish(row, chats);
  setRemoteChatsKnown(row.key, true);
  unconfirmed.delete(row.key);
}

/** Has the window know a workspace there without going to it, for a tab that comes back. */
export async function readRemoteWorkspace(key: string): Promise<boolean> {
  const bridge = activeRemoteHostBridge(), read = bridge && await Promise.all([bridge.workspace(key), bridge.chats(key)]).catch(() => null);
  if (!read || activeRemoteHostBridge() !== bridge) return false;
  known(...read);
  return true;
}

/** How long a start may take to name its computers' workspaces, and to connect them again. */
const LINK_WAIT_MS = 10_000;

/**
 * Opens what a computer link names, if this device lists it: nothing connects or is asked for on
 * its account. An app that has only just started first hears of its computers.
 */
export async function openRemoteLink(destination: string, current: () => boolean): Promise<boolean> {
  const target = remoteTargetForValue(destination);
  if (!target) return false;
  const key = remoteWorkspaceKey(target), listed = () => !!activeRemoteHostBridge()?.rows.view().some(row => row.key === key);
  // One that connects by itself is about to answer. Any other opens as this device kept it.
  const ready = () => activeRemoteHostBridge()?.has(target.hostId) === false
    || listed() && (activeRemoteHostBridge()!.connected(key) || !activeRemoteHostBridge()!.host(target.hostId)?.reconnects);
  await new Promise<void>(resolve => {
    let bridge: RemoteHostBridge | null = null, stopRows = () => {};
    const done = () => { clearTimeout(timer); stopRouter(); stopRows(); resolve(); };
    const look = () => {
      if (bridge !== activeRemoteHostBridge()) {
        stopRows();
        bridge = activeRemoteHostBridge();
        stopRows = bridge?.rows.subscribe(() => { if (ready() || !current()) done(); }) ?? (() => {});
      }
      if (ready() || !current()) done();
    };
    const timer = setTimeout(() => done(), LINK_WAIT_MS), stopRouter = onRemoteRouterChange(() => look());
    look();
  });
  if (!current()) return false;
  if (listed()) return openRemoteWorkspace(destination);
  toast.info("That chat or workspace couldn't be found.");
  return false;
}

/** Shown as this device last knew them, until their computer answers. Whatever a start brings back is. */
const unconfirmed = new Set<string>(openRemoteWorkspaceKeys());
/** Chats that a start brought back by their id alone. */
const unnamed = new Set<string>(restoredRemoteChats().map(chat => chat.id).filter(id => !isNewRemoteChat(id)));

/** The person went somewhere else meanwhile, or the feature went off. */
const moved = (bridge: RemoteHostBridge, version: number | undefined) =>
  useWorkspaceStore.getState().navigationVersion !== version || activeRemoteHostBridge() !== bridge;

function publish(row: Pick<RemoteWorkspaceView, "key" | "hostId" | "workspaceId" | "title" | "branch" | "repository"> & { status?: string }, chats: readonly RemoteChatView[]): void {
  const { key } = row, { chats: open, dispatch } = useWorkspaceStore.getState(), places = new Map(open.map(chat => [chat.id, chat.createdAt]));
  publishRemoteProject(key, row.repository.name);
  publishRemoteWorkspaceRow(remoteWorkspaceRow({ hostId: row.hostId, workspaceId: row.workspaceId }, row));
  dispatch({ type: "MERGE_CHATS", chats: chats.map(chat => ({ ...remoteChatThread(key, chat), ...(places.has(chat.key) && { createdAt: places.get(chat.key)! }) })) });
  nameChats(chats);
}

/** The rest of what a start brought back of this workspace is gone there. */
function dropMissing(key: string, chats: readonly RemoteChatView[]): void {
  const there = new Set(chats.map(chat => chat.key)), { chats: open, dispatch } = useWorkspaceStore.getState();
  for (const { id, folder } of open) if (folder === key && unnamed.delete(id) && !there.has(id)) dispatch({ type: "DELETE_CHAT", id });
}

/** Names what a start brought back from what this device kept, while its computer doesn't answer. For every
 * change of the list, until nothing is without a name: false from then on. */
export function nameSavedRemoteWorkspaces(bridge: RemoteHostBridge): boolean {
  const waiting = openRemoteWorkspaceKeys().filter(key => !remoteProjectForFolder(key)?.name);
  if (!waiting.length || activeRemoteHostBridge() !== bridge) return !!waiting.length;
  const rows = new Map(bridge.rows.view().map(row => [row.key, row]));
  for (const key of waiting) {
    const row = rows.get(key);
    if (!row || !unconfirmed.has(key) || bridge.connected(key) || bridge.host(row.hostId)?.expired) continue;
    publish(row, row.saved);
    if (row.saved.length) setRemoteChatsKnown(key, true);
  }
  return true;
}

function nameChats(chats: readonly RemoteChatView[]): void {
  const { chats: open, dispatch } = useWorkspaceStore.getState(), shown = new Map(open.map(chat => [chat.id, chat.title]));
  for (const { key: id, title } of chats) if (shown.has(id) && shown.get(id) !== (title ?? "")) dispatch({ type: "UPDATE_CHAT_TITLE", id, title: title ?? "" });
}

/** A chat gets its name after its first turn. Only those the window has: one that was closed stays closed. */
export async function nameRemoteChats(bridge: RemoteHostBridge, key: string): Promise<void> {
  if (!openRemoteWorkspaceKeys().includes(key) || unconfirmed.has(key)) return;
  const chats = await bridge.chats(key).catch(() => []);
  if (activeRemoteHostBridge() === bridge) nameChats(chats);
}

function show(key: string, chatId: string | null): boolean {
  if (!openShellWorkspace({ id: key, path: key, repoRoot: key })) return false;
  if (chatId) useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_CHAT", id: chatId });
  return true;
}

/** Empties what the window has open of a computer past its limit. The places stay, and so do drafts, for when it answers. */
export function hideExpiredRemoteWorkspaces(bridge: RemoteHostBridge): void {
  for (const key of openRemoteWorkspaceKeys()) {
    const { hostId, workspaceId } = parseRemoteWorkspaceKey(key)!, host = bridge.host(hostId);
    if (!host?.expired) continue;
    const chats = useWorkspaceStore.getState().chats.filter(chat => chat.folder === key);
    for (const chat of chats) useSessionsStore.getState().removeSession(chat.id);
    publish({ key, hostId, workspaceId, title: host.name, branch: "", repository: { repositoryId: "", name: host.name } },
      chats.map(({ id, agentId, updatedAt }) => ({ key: id, chatId: id, title: null, agentId, updatedAt })));
    unconfirmed.add(key);
  }
}

/** Once a computer answers, what was shown without it is read from it. */
export async function confirmRemoteWorkspaces(bridge: RemoteHostBridge): Promise<void> {
  await Promise.all([...unconfirmed].filter(key => bridge.connected(key)).map(async key => {
    unconfirmed.delete(key);
    try {
      const [row, chats] = await Promise.all([bridge.workspace(key), bridge.chats(key)]);
      if (activeRemoteHostBridge() === bridge && openRemoteWorkspaceKeys().includes(key)) {
        publish(row, chats);
        dropMissing(key, chats);
        setRemoteChatsKnown(key, true);
      }
    } catch (error) {
      if (error instanceof RemoteRefusedError && error.reason === "unknown-workspace") forgetRemoteWorkspaces(target => remoteWorkspaceKey(target) !== key);
      else if (openRemoteWorkspaceKeys().includes(key)) unconfirmed.add(key);
    }
  }));
}

/** Removes from the window what it holds of remote workspaces it may no longer show. */
export function forgetRemoteWorkspaces(keeps: (workspace: RemoteWorkspaceTarget) => boolean = () => false): void {
  forgetRemoteUnread(keeps);
  const folders = openRemoteWorkspaceKeys().filter(key => !keeps(parseRemoteWorkspaceKey(key)!));
  if (!folders.length) return;
  const { chats, dispatch } = useWorkspaceStore.getState();
  for (const chat of chats) if (isRemoteDestinationValue(chat.folder) && folders.includes(chat.folder)) useSessionsStore.getState().removeSession(chat.id);
  for (const folder of folders) {
    unconfirmed.delete(folder);
    forgetRemoteProject(folder);
    forgetRemoteWorkspaceRow(folder);
  }
  clearTerminalFolders(folders);
  dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders });
  clearChatPaneFolders(folders);
  for (const folder of folders) closeShellTabsForWorkspace(folder);
  // Tabs of the other organizations are only on disk.
  rewriteSavedShellTabs();
  rememberRemotePlaces(useWorkspaceStore.getState().chats);
}
