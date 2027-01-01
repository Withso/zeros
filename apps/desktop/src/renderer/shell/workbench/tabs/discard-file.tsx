// ──────────────────────────────────────────────────────────
// discard-file — shared per-file discard (logic + confirm dialog)
// ──────────────────────────────────────────────────────────
//
// Used by BOTH the Changes-list row action and the workbench diff header, so the
// destructive discard behaves identically in both places. Tracked files revert
// to HEAD; untracked / staged-new files are deleted (they have no HEAD state).

import {
  Button,
  ButtonShortcut,
  Dialog,
  DialogContent,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/renderer/shared/ui/primitives";
import {
  gitClean,
  gitDiscard,
  gitStatus,
  gitUnstage,
  type StatusResult,
} from "@/renderer/platform/git";
import { isCloudWorkspace } from "@/renderer/platform/bridge/cloud-workspace-key";
import { editorDraftStamp, forgetEditorDraft } from "./code-editor/draft-journal";

function baseName(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

export type DiscardOutcome = "removed" | "reverted";
export type DiscardOperation = "clean" | "unstage-clean" | "discard";

const discardRequests = new Map<string, Promise<DiscardOutcome | null>>();

/** Resolve the safe git operation and the workbench path lifecycle from a live
 *  status snapshot. Kept pure so untracked, staged-new, rename, and tracked
 *  cases are regression-testable without invoking git. */
export function planDiscard(
  status: StatusResult,
  path: string,
): {
  operation: DiscardOperation;
  outcome: DiscardOutcome;
  isNewFile: boolean;
  /** A rename must restore BOTH sides: only restoring the destination can leave
   * the original path deleted in the index/worktree. */
  restorePaths?: string[];
} {
  const staged = status.staged.find(file => file.path === path);
  if (!staged && status.untracked.includes(path)) {
    return { operation: "clean", outcome: "removed", isNewFile: true };
  }

  const change = staged ?? status.unstaged.find(file => file.path === path);
  // A staged add (or intent-to-add reported on the unstaged side) has no HEAD
  // version. Remove its index entry before cleaning the resulting untracked
  // path. `status:"added"` here is HEAD-relative, unlike the Changes list's
  // branch-vs-base display status, so it cannot mean "added in an old commit".
  if (change?.status === "added") {
    return {
      operation: "unstage-clean",
      outcome: "removed",
      isNewFile: true,
    };
  }

  // Reverting a working-tree rename restores the old path and removes the
  // destination path currently open in workbench. It is not a destructive "new
  // file delete" for dialog wording, but its destination tab must still close.
  const renamed = change?.status === "renamed" && change.oldPath !== path;
  return {
    operation: "discard",
    outcome: renamed ? "removed" : "reverted",
    isNewFile: false,
    ...(renamed && change?.oldPath
      ? { restorePaths: [change.oldPath, path] }
      : {}),
  };
}

/** Discard one file's working-tree changes. Untracked / staged-new files are
 *  DELETED (no HEAD to revert to); tracked files are fully reverted to HEAD.
 *
 *  The file's real state is ALWAYS resolved from `git status` — never from a
 *  caller-supplied label. Critical because the "All changes" list labels every
 *  new-file-mode as "added" (the diff-vs-base parser can't tell a brand-new
 *  file from one an agent ADDED IN A COMMIT). Trusting that label routed a
 *  committed file to clean — which only removes untracked files → a silent
 *  no-op. Self-resolving keeps the Changes-list and workbench Discard buttons
 *  behaving identically and correctly. */
async function performDiscard(
  workspaceId: string,
  path: string,
  cwd: string,
  expectedNew?: boolean,
): Promise<DiscardOutcome | null> {
  const confirmed = editorDraftStamp();
  // A destination-only pathspec makes Git report a staged rename as an add.
  const status = await gitStatus(workspaceId, { includeTracking: false });
  const plan = planDiscard(status, path);
  if (expectedNew !== undefined && plan.isNewFile !== expectedNew) {
    throw new Error(
      `${baseName(path)} changed since the confirmation opened; review its current Changes state and try again`,
    );
  }
  // Older Cloud workers restore from the index, so staged additions still need unstage then clean there.
  const singleRestore = plan.operation === "unstage-clean" && !isCloudWorkspace(cwd);
  switch (singleRestore ? "discard" : plan.operation) {
    case "clean":
      await gitClean({ workspaceId, paths: [path] });
      break;
    case "unstage-clean":
      await gitUnstage({ workspaceId, paths: [path] });
      // A deleted addition has no file left to clean. A folder may now occupy its name.
      if (status.unstaged.some(file => file.path === path && file.status === "deleted")) break;
      await gitClean({ workspaceId, paths: [path] });
      break;
    case "discard": {
      const paths = plan.restorePaths ?? [path];
      await gitDiscard({ workspaceId, paths });
      // Older workers restore from the index and report success even when
      // the staged change remains. Keep the draft until Git confirms removal.
      if (isCloudWorkspace(cwd) && status.staged.some(file => file.path === path)) {
        const after = await gitStatus(workspaceId, { paths, includeTracking: false });
        if (after.staged.some(file => paths.includes(file.path))) {
          throw new Error("The file still has staged changes.");
        }
      }
      break;
    }
  }
  for (const file of plan.restorePaths ?? []) {
    if (file !== path) forgetEditorDraft(cwd, file, confirmed);
  }
  return forgetEditorDraft(cwd, path, confirmed) ? plan.outcome : null;
}

export function discardPath(
  workspaceId: string,
  path: string,
  options: { cwd: string; expectedNew?: boolean },
): Promise<DiscardOutcome | null> {
  const key = JSON.stringify([workspaceId, options.cwd, path, options.expectedNew]);
  const pending = discardRequests.get(key);
  if (pending) return pending;

  const request = performDiscard(
    workspaceId,
    path,
    options.cwd,
    options.expectedNew,
  ).finally(() => {
    if (discardRequests.get(key) === request) discardRequests.delete(key);
  });
  discardRequests.set(key, request);
  return request;
}

/** Confirm before a destructive discard. ⌘/Ctrl+↵ confirms; default focus is
 *  Cancel so a stray Enter can't discard. */
export function DiscardDialog({
  path,
  isNew,
  onCancel,
  onConfirm,
}: {
  path: string;
  /** Untracked / staged-new → "delete" wording (irreversible, no HEAD). */
  isNew: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const name = baseName(path);
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="max-w-md" onSubmitShortcut={onConfirm}>
        <DialogHeader>
          <DialogTitle>
            {isNew ? "Delete untracked file?" : "Discard file changes?"}
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {isNew ? (
              <>
                Delete{" "}
                <code className="bg-bg2-hover text-fg1 rounded-sm px-1 py-0.5 font-mono">
                  {name}
                </code>
                ? It isn’t tracked by Git, so this can’t be undone.
              </>
            ) : (
              <>
                Discard all changes to{" "}
                <code className="bg-bg2-hover text-fg1 rounded-sm px-1 py-0.5 font-mono">
                  {name}
                </code>
                ? This action cannot be undone.
              </>
            )}
          </DialogDescription>
        </DialogBody>
        <DialogFooter>
          <Button autoFocus variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm} aria-keyshortcuts="Meta+Enter Control+Enter">
            {isNew ? "Delete file" : "Discard"}
            <ButtonShortcut keys="⌘↵" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
