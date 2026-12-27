import { useState } from "react";

import { chatUnread, markChatUnread } from "../features/agent/chat-unread";
import { isSideChat } from "../features/agent/side-chat-seeds";
import type { Workspace } from "../platform/git";
import { cloudFolderIsReader } from "./cloud-workspace-creators";
import { loadProjects } from "./projects-store";
import { isRemoteDestinationValue } from "./remote-destination";
import type { WorkspaceState } from "./store";
import { workspaceIsReadOnly } from "./workspace-history";
import { folderIsOwnedByWorkspace } from "./workspace-resolution";
import { selectChatToRestoreForFolder, useWorkspaceStore } from "./workspace-store";

/** The chat that marking a workspace unread marks: the one opening it lands
 *  on, so opening reads it again. A terminal tab shows no unread dot and a
 *  side chat can stay behind another Workbench tab, so neither takes the mark.
 *  Null when the workspace is unread already or opens on no chat to read. */
export function chatToMarkUnread(state: WorkspaceState, workspace: Workspace): string | null {
  if (workspace.kind === "design" || workspaceIsReadOnly(workspace) ||
    cloudFolderIsReader(workspace.path) || isRemoteDestinationValue(workspace.path)) return null;
  const projects = loadProjects();
  const open = state.chats.filter((chat) => !chat.archived && folderIsOwnedByWorkspace(workspace, chat.folder, projects));
  if (open.some((chat) => chatUnread(chat.id))) return null;
  const chats = open.filter((chat) => chat.kind !== "terminal" && !isSideChat(chat));
  return selectChatToRestoreForFolder({ ...state, chats }, workspace.path);
}

/** "Mark as unread" for an open workspace menu, or null to leave it out. Read
 *  once as the menu opens, so the item stays put while the menu closes. */
export function useMarkWorkspaceUnread(workspace: Workspace): (() => void) | null {
  const [chatId] = useState(() => chatToMarkUnread(useWorkspaceStore.getState(), workspace));
  return chatId ? () => markChatUnread(chatId) : null;
}
