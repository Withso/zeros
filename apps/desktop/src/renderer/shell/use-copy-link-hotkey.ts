// ⌃⌘C → Copy the active chat's link, or the workspace's when no chat is open.

import { useEffect } from "react";

import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../platform/git";
import {
  copyCloudChatLink,
  copyCloudWorkspaceLink,
  isCloudChatOfWorkspace,
  useCanCopyCloudChatLink,
  useCanCopyCloudWorkspaceLink,
} from "../state/cloud-workspace-link-actions";
import { copyLocalLink, useCanCopyLocalLink } from "../state/local-link-actions";
import { matchesShortcutLetter } from "../shared/lib/shortcut-letter";
import { useWorkspaceStore, type ChatThread } from "../state/store";
import { folderIsWithinRoot } from "../state/workspace-resolution";

export type CopyLinkTarget = { kind: "chat"; chatId: string } | { kind: "workspace" } | null;

/** What ⌃⌘C copies, by the chat tab's and workspace menu's own rules: the
 * active agent chat of this workspace, else the workspace. A cloud chat
 * without a numbered link copies nothing, as its menu offers nothing. */
export function copyLinkTarget(
  state: { activeChatId: string | null; chats: readonly ChatThread[] },
  workspace: Workspace,
  can: { local: boolean; cloudChat: boolean; cloudWorkspace: boolean },
): CopyLinkTarget {
  const cloud = isCloudWorkspace(workspace.path);
  const chat = state.chats.find((row) => row.id === state.activeChatId);
  const ownChat = chat && chat.kind !== "terminal" && !chat.archived && (cloud
    ? isCloudChatOfWorkspace(workspace, chat.id)
    : folderIsWithinRoot(chat.folder, workspace.path));
  if (ownChat) return (cloud ? can.cloudChat : can.local) ? { kind: "chat", chatId: chat.id } : null;
  return (cloud ? can.cloudWorkspace : can.local) ? { kind: "workspace" } : null;
}

/** Unlike ⌘C these keys never copy text or type, so they work in the message
 * box, in a terminal and with text selected too. */
function matchesCopyLinkKey(event: KeyboardEvent): boolean {
  return event.metaKey && event.ctrlKey && !event.altKey && !event.shiftKey &&
    !event.repeat && !event.isComposing && matchesShortcutLetter(event, "c");
}

export function useCopyLinkHotkey(workspace: Workspace | null, enabled: boolean): void {
  const local = useCanCopyLocalLink(workspace);
  const cloudChat = useCanCopyCloudChatLink(workspace);
  const cloudWorkspace = useCanCopyCloudWorkspaceLink(workspace);
  useEffect(() => {
    if (!enabled || !workspace || !(local || cloudChat || cloudWorkspace)) return;
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !matchesCopyLinkKey(event)) return;
      const target = copyLinkTarget(useWorkspaceStore.getState(), workspace, { local, cloudChat, cloudWorkspace });
      if (!target) return;
      event.preventDefault();
      const cloud = isCloudWorkspace(workspace.path);
      if (target.kind === "chat") void (cloud ? copyCloudChatLink(workspace, target.chatId) : copyLocalLink(workspace, target.chatId));
      else void (cloud ? copyCloudWorkspaceLink(workspace) : copyLocalLink(workspace));
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [cloudChat, cloudWorkspace, enabled, local, workspace]);
}
