import { useCallback, useState, type ReactNode } from "react";

import { gitErrorDescription, type Workspace } from "../../platform/git";
import { notifyWorkspacesChanged } from "../../state/use-projects";
import {
  Button,
  ButtonShortcut,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import {
  continueWorkspaceOnNewBranch,
  stageContinueNote,
  toastContinued,
} from "./continue-on-new-branch";

const running = new Set<string>();

/** Continue from a menu: run at once after a merged PR, otherwise confirm
 * first, since commits on the current branch stay behind on it. */
export function useContinueOnNewBranch(workspace: Workspace): {
  request: () => void;
  dialog: ReactNode;
} {
  const [confirming, setConfirming] = useState(false);
  const run = useCallback(async () => {
    if (running.has(workspace.id)) return;
    running.add(workspace.id);
    try {
      const res = await continueWorkspaceOnNewBranch(workspace);
      notifyWorkspacesChanged(workspace.repoSlug);
      const noted = stageContinueNote(workspace, {
        previousBranch: workspace.branch,
        branch: res.branch,
        baseBranch: workspace.baseBranch,
        mergedPr: workspace.prState === "merged" ? workspace.prNumber : null,
        startCommit: res.startCommit,
        conflicts: res.conflicts,
      });
      toastContinued(res, noted);
    } catch (err) {
      toast.error("Couldn't continue on a new branch", { description: gitErrorDescription(err) });
    } finally {
      running.delete(workspace.id);
    }
  }, [workspace]);

  const request = useCallback(() => {
    if (workspace.prState === "merged") void run();
    // Opened after the menu closes so its focus restore does not dismiss it.
    else window.setTimeout(() => setConfirming(true), 0);
  }, [run, workspace.prState]);

  const confirm = () => {
    setConfirming(false);
    void run();
  };

  const dialog = confirming ? (
    <Dialog open onOpenChange={(open) => !open && setConfirming(false)}>
      <DialogContent className="max-w-md" onSubmitShortcut={confirm}>
        <DialogHeader>
          <DialogTitle>Continue on a new branch?</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {`Starts a new branch from the latest ${workspace.baseBranch} in this workspace. Uncommitted edits come along. Commits on ${workspace.branch}, pushed or not, stay on that branch.`}
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button autoFocus variant="ghost" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
          <Button onClick={confirm} aria-keyshortcuts="Meta+Enter Control+Enter">
            Continue
            <ButtonShortcut keys="⌘↵" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;

  return { request, dialog };
}
