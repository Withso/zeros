import { toast } from "../../shared/ui/primitives/elements";
import type { PrMergeResult } from "../../platform/git";

/** After a merge that asked to delete its head branch: a quiet note when GitHub refused. A deleted branch, or one
 *  left on purpose (default, protected, a fork, used by another open PR, or deleted by GitHub itself), says nothing. */
export function noticeBranchDeletion(result: PrMergeResult): void {
  const deletion = result.branchDeletion;
  if (deletion?.status !== "failed") return;
  toast.info(deletion.branch ? `Couldn't delete ${deletion.branch}` : "Couldn't delete the branch", {
    description: deletion.reason ?? "The pull request merged. Delete the branch on GitHub if you no longer need it.",
  });
}
