import { Hash, Link } from "lucide-react";

import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../platform/git";
import { copyToClipboardWithFallback } from "../../shared/lib/clipboard";
import { ContextMenuContent, ContextMenuItem } from "../../shared/ui/primitives/context-menu";
import { toast } from "../../shared/ui/primitives/elements";
import { copyCloudWorkspaceLink, useCanCopyCloudWorkspaceLink } from "../../state/cloud-workspace-link-actions";
import { copyLocalLink, useCanCopyLocalLink } from "../../state/local-link-actions";

/** The id the workspace API and `zeros local` take: a cloud workspace's id, or
 * a managed Local workspace's `ws_` id. Folder workspaces have none. */
export function workspaceCopyId(workspace: Pick<Workspace, "id" | "path"> | null): string | null {
  if (!workspace) return null;
  if (isCloudWorkspace(workspace.path)) {
    try {
      const target = parseCloudWorkspaceKey(workspace.path);
      return target && target.relativePath === "" ? target.workspaceId : null;
    } catch {
      return null;
    }
  }
  return workspace.id.startsWith("ws_") ? workspace.id : null;
}

/** The workspace menus' Copy link, and Copy ID, for one workspace. */
export function useWorkspaceLinkActions(workspace: Workspace | null): {
  copyLink?: () => void;
  copyId?: () => void;
} {
  const canCopyLocal = useCanCopyLocalLink(workspace);
  const canCopyCloud = useCanCopyCloudWorkspaceLink(workspace);
  const id = workspaceCopyId(workspace);
  return {
    copyLink: workspace && (canCopyCloud || canCopyLocal)
      ? () => void (canCopyCloud ? copyCloudWorkspaceLink(workspace) : copyLocalLink(workspace))
      : undefined,
    copyId: id ? () => void copyToClipboardWithFallback(id).then((copied) => {
      if (copied) toast.success("ID copied.");
      else toast.error("Couldn't write to the clipboard — focus the app and retry.");
    }) : undefined,
  };
}

export type WorkspaceLinkActions = ReturnType<typeof useWorkspaceLinkActions>;

export const hasWorkspaceLinkActions = (actions: WorkspaceLinkActions | undefined): actions is WorkspaceLinkActions =>
  !!actions && (!!actions.copyLink || !!actions.copyId);

/** Right-click on a workspace's number: Copy link and Copy ID. */
export function WorkspaceNumberMenuContent({ actions }: { actions: WorkspaceLinkActions }) {
  return (
    <ContextMenuContent>
      {actions.copyLink && (
        <ContextMenuItem onSelect={actions.copyLink}>
          <Link />
          <span>Copy link</span>
        </ContextMenuItem>
      )}
      {actions.copyId && (
        <ContextMenuItem onSelect={actions.copyId}>
          <Hash />
          <span>Copy ID</span>
        </ContextMenuItem>
      )}
    </ContextMenuContent>
  );
}
