// Right-click on a session copies its transcript or a link to it: a parent or
// child session in the workspace header and its session menus, a split pane's
// session row, and a side chat's Workbench tab. The same three items for Local
// and cloud workspaces, live or archived; the transcript is read from saved
// history, so a session never shown on this device still copies in full.
import type { ReactElement } from "react";
import { ClipboardList, Copy, Link } from "lucide-react";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { TranscriptMode } from "../../features/agent/transcript-format";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/renderer/shared/ui/primitives/context-menu";
import {
  copyCloudChatLink,
  isCloudChatOfWorkspace,
  useCanCopyCloudChatLink,
} from "../../state/cloud-workspace-link-actions";
import { copyLocalLink, useCanCopyLocalLink } from "../../state/local-link-actions";
import type { ChatThread } from "../../state/store";
import { useArchivedWorkspaces, useLiveWorkspaces } from "../../state/use-projects";
import { findWorkspaceForFolder, folderIsWithinRoot } from "../../state/workspace-resolution";
import { copyChatTranscript } from "../copy-chat-transcript";

export function SessionContextMenu({ chat, children }: { chat: ChatThread; children: ReactElement }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56" data-session-context-menu={chat.id}>
        <SessionCopyItems chat={chat} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Mounted only while the menu is open, so its workspace reads cost nothing at rest. */
function SessionCopyItems({ chat }: { chat: ChatThread }) {
  const { workspaces: live } = useLiveWorkspaces();
  const { workspaces: archived } = useArchivedWorkspaces();
  // The session's own workspace: a child session can live in a child workspace.
  const workspace = findWorkspaceForFolder(chat.folder, live) ?? findWorkspaceForFolder(chat.folder, archived) ?? null;
  const canCopyLocalLink = useCanCopyLocalLink(workspace);
  const canCopyCloudLink = useCanCopyCloudChatLink(workspace);
  const cloud = !!workspace && isCloudWorkspace(workspace.path);
  const linkWorkspace = workspace && !chat.archived &&
    (cloud
      ? canCopyCloudLink && isCloudChatOfWorkspace(workspace, chat.id)
      : canCopyLocalLink && folderIsWithinRoot(chat.folder, workspace.path))
    ? workspace
    : null;
  const copy = (mode: TranscriptMode) =>
    void copyChatTranscript(chat.id, mode, { title: chat.title, folder: chat.folder, exportedAt: Date.now() });
  return (
    <>
      <ContextMenuItem onSelect={() => copy("concise")}>
        <ClipboardList />
        <span>Copy concise transcript</span>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => copy("full")}>
        <Copy />
        <span>Copy full transcript</span>
      </ContextMenuItem>
      {linkWorkspace && (
        <ContextMenuItem
          onSelect={() =>
            void (cloud ? copyCloudChatLink(linkWorkspace, chat.id) : copyLocalLink(linkWorkspace, chat.id))
          }
        >
          <Link />
          <span>Copy link</span>
        </ContextMenuItem>
      )}
    </>
  );
}
