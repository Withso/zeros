import type * as Engine from "@zeros/design-engine/host/git";
import { GitError } from "@zeros/design-engine/git-errors";
import { designCheckouts, designHost, unavailable } from "../host-state";
import { runGit } from "./git-exec";
import { gitIndexFingerprint } from "./git-index-fingerprint";

export { assertGitCheckpointReady } from "./git-ops";
export type { Workspace } from "@zeros/design-engine/host/git";

export const getWorkspaceById: typeof Engine.getWorkspaceById = workspaceId => designCheckouts().find(workspace => workspace.id === workspaceId) ?? null;
export const listWorkspaces: typeof Engine.listWorkspaces = options => options?.archived === true ? [] : designCheckouts();

function checkout(workspaceId: string) {
  const workspace = getWorkspaceById(workspaceId);
  if (!workspace) throw new GitError({ code: "WORKSPACE_NOT_FOUND", message: "This request belongs to another workspace." });
  return workspace;
}

// Exact repository paths, never pathspec programs: `--` alone does not disable `:(glob)` or `:(exclude)`.
function literal(paths: readonly string[]): string[] {
  if (!paths.length || paths.some(path => typeof path !== "string" || !path || path.includes("\0")))
    throw new GitError({ code: "VALIDATION_FAILED", message: "Invalid Git paths." });
  return paths.map(path => `:(literal)${path}`);
}

export const stagePaths: typeof Engine.stagePaths = async options => {
  await runGit(checkout(options.workspaceId).path, ["add", ...(options.force ? ["-f"] : []), "--", ...literal(options.paths)]);
};

export const unstagePaths: typeof Engine.unstagePaths = async options => {
  // reset accepts an unborn HEAD and removes only the selected index entries; neither touches the draft.
  await runGit(checkout(options.workspaceId).path, ["reset", "--quiet", "--", ...literal(options.paths)]);
};

export const commit: typeof Engine.commit = async options => {
  const workspace = checkout(options.workspaceId);
  if (!options.message) throw new GitError({ code: "VALIDATION_FAILED", message: "commit: 'message' must be a non-empty string" });
  if (options.expectedIndexFingerprint && await gitIndexFingerprint(workspace.path) !== options.expectedIndexFingerprint)
    throw new GitError({ code: "VALIDATION_FAILED", message: "The staged Design checkpoint changed. Review it again before committing." });
  const committer = designHost().commit;
  if (!committer) throw unavailable("Committing from Design");
  return await committer(options.workspaceId, options.message) as Awaited<ReturnType<typeof Engine.commit>>;
};

export const renameDesignDirectory: typeof Engine.renameDesignDirectory = async () => { throw unavailable("Renaming a Design folder"); };
