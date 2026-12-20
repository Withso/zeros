import type { Workspace } from "../platform/git";
import { toast } from "../shared/ui/primitives/elements";
import { workspaceLabel } from "./workspace-tabs";

/** A run failed in `folder`. Toast only when that workspace is not on screen:
 * there, its Run tab and row already say so. */
export function toastRunFailure(args: {
  folder: string;
  workspaces: readonly Workspace[];
  onScreenWorkspaceId: string | null;
  open(workspace: Workspace): void;
}): void {
  const workspace = args.workspaces.find((row) => row.path === args.folder);
  if (!workspace || workspace.id === args.onScreenWorkspaceId) return;
  toast.error(`Run failed in ${workspaceLabel(workspace)}`, {
    action: { label: "Open workspace", onClick: () => args.open(workspace) },
  });
}
