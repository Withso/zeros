// A window that once took a Cloud machine's project folder (`/home/user/two`)
// for a folder of this Mac also saved it as one: as the last place, the last
// chat there, the side tabs, and the chat among this Mac's own. The chat's ID
// still names its workspace, so what was saved is read as that workspace again.
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { cloudFolderForChatId } from "./boot-active-chat";
import type { PersistedUiState } from "./persist-ui-state";
import type { ChatThread } from "./store";

type SavedChat = Pick<ChatThread, "id" | "folder" | "updatedAt" | "archived">;
export type SavedCloudPlaces = ReadonlyMap<string, { folder: string; chatId: string }>;

/** Which workspace each such path is. Two can share one: the chat that was open
 * decides, then the one last viewed there, then the newest. `isOurs`: a folder
 * of a project on this Mac stays that, whatever chat names it. */
export function savedCloudPlaces(chats: readonly SavedChat[], ui: Partial<PersistedUiState>, isOurs: (path: string) => boolean): SavedCloudPlaces {
  const places = new Map<string, { folder: string; chatId: string }>();
  const note = (path: string | undefined, chatId: string) => {
    const folder = cloudFolderForChatId(chatId);
    if (folder && path && !isCloudWorkspace(path) && !places.has(path) && !isOurs(path)) places.set(path, { folder, chatId });
  };
  const live = chats.filter(chat => !chat.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const open = live.find(chat => chat.id === ui.activeChatId);
  if (open) note(open.folder, open.id);
  for (const [path, chatId] of Object.entries(ui.activeChatByFolder ?? {})) note(path, chatId);
  for (const chat of live) note(chat.folder, chat.id);
  return places;
}

/** The saved route with those paths read as their workspaces. A chat this Mac
 * made in the missing folder gives way to the workspace's own. */
export function withCloudPlaces(ui: Partial<PersistedUiState>, places: SavedCloudPlaces, chats: readonly SavedChat[]): Partial<PersistedUiState> {
  if (!places.size) return ui;
  const at = (path: string | null | undefined) => path ? places.get(path)?.folder ?? path : null;
  const open = ui.activeChatId && !cloudFolderForChatId(ui.activeChatId) ? chats.find(chat => chat.id === ui.activeChatId) : undefined;
  const chatsAt = Object.entries(ui.activeChatByFolder ?? {});
  return {
    ...ui,
    ...(open && places.has(open.folder) ? { activeChatId: places.get(open.folder)!.chatId } : {}),
    lastWorkspaceFolder: at(ui.lastWorkspaceFolder),
    newAgentFolder: at(ui.newAgentFolder),
    activeChatByFolder: {
      ...Object.fromEntries([...places.values()].map(({ folder, chatId }) => [folder, chatId])),
      ...Object.fromEntries(chatsAt.filter(([path]) => !places.has(path))),
    },
  };
}
