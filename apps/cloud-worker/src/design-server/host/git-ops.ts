import type * as Engine from "@zeros/design-engine/host/git-ops";
import { GitError } from "@zeros/design-engine/git-errors";
import { unavailable } from "../host-state";
import { runGit } from "./git-exec";
import { getInProgressState } from "./git-repo";

export const assertGitCheckpointReady: typeof Engine.assertGitCheckpointReady = async cwd => {
  const inProgress = await getInProgressState(cwd);
  if (inProgress) {
    throw new GitError({
      code: inProgress === "merge" ? "MERGE_IN_PROGRESS" : inProgress === "rebase" ? "REBASE_IN_PROGRESS" : "VALIDATION_FAILED",
      message: `An explicit ${inProgress} continuation is required before creating another checkpoint.`,
      remediation: "Resolve the operation with Continue or Abort, then retry the checkpoint.",
    });
  }
  const { stdout: unmerged } = await runGit(cwd, ["ls-files", "--unmerged", "-z"], { readOnly: true });
  if (unmerged.length > 0) {
    throw new GitError({ code: "VALIDATION_FAILED", message: "Unmerged paths must be resolved before creating a checkpoint.",
      remediation: "Resolve every conflict through Continue or Abort, then retry." });
  }
};

export const commitDesignMetadataRemoval: typeof Engine.commitDesignMetadataRemoval = async () => { throw unavailable("Removing a Design folder"); };
