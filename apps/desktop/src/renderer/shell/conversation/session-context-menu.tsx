// Right-click on a session copies its transcript or a link to it: a parent or
// child session in the workspace header and its session menus, a split pane's
// session row, and a side chat's Workbench tab. The same three items for Local
// and cloud workspaces, live or archived; the transcript is read from saved
// history, so a session never shown on this device still copies in full.
import type { ReactElement } from "react";
import type { Workspace } from "../../platform/git";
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
import { buildLocalMainWorkspace, canRestoreFolderWorkspace } from "../../state/local-main-workspace";
import type { Project } from "../../state/projects-store";
import { useArchivedWorkspaces, useLiveWorkspaces, useProjects } from "../../state/use-projects";
import { findProjectForFolder, findWorkspaceForFolder, folderIsWithinRoot } from "../../state/workspace-resolution";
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
  const { projects } = useProjects();
  // The session's own workspace (a child session can live in a child
  // workspace), else its registered plain folder, as useActiveWorkspace resolves it.
  const workspace = findWorkspaceForFolder(chat.folder, live) ?? findWorkspaceForFolder(chat.folder, archived) ??
    plainFolderWorkspace(chat.folder, projects);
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

function plainFolderWorkspace(folder: string, projects: Project[]): Workspace | null {
  const project = findProjectForFolder(folder, projects);
  if (!project || !canRestoreFolderWorkspace(project)) return null;
  const workspace = buildLocalMainWorkspace(project);
  return findWorkspaceForFolder(folder, [workspace]) ?? null;
}
