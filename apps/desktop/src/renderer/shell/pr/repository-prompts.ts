import { useResolvedSettings } from "../../features/settings/use-settings";
import { cloudTargetForValue, isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { cloudGithubPrAuthorityFor } from "../../platform/cloud-github-pr";
import { useCloudRepositoryPrompts } from "../../features/settings/cloud-behavior-settings";
import type { Workspace } from "../../platform/git";
import { NO_REPOSITORY_PROMPTS, repositoryPromptsFrom, type RepositoryPrompts } from "./repository-prompt-text";

export { buildReviewRequest, withRepositoryInstructions, type RepositoryPrompts } from "./repository-prompt-text";

/** The workspace's prompts: Local from the same keyed settings snapshot the PR
 *  row reads, cloud from the person's cloud repository settings. */
export function useRepositoryPrompts(workspace: Pick<Workspace, "id" | "path" | "repoRoot" | "organizationId"> | null, enabled = true): RepositoryPrompts {
  const local = !!workspace && !isCloudWorkspace(workspace.path);
  const { resolved, readError } = useResolvedSettings(
    workspace?.path, workspace?.repoRoot, enabled && local, workspace?.organizationId ?? undefined);
  const cloud = local ? null : cloudTarget(workspace?.id);
  // The verified repository the cloud PR actions already require.
  const repository = cloud ? cloudGithubPrAuthorityFor(workspace?.id)?.repository ?? null : null;
  const cloudPrompts = useCloudRepositoryPrompts(cloud?.organizationId ?? null, repository, enabled && !!cloud);
  if (cloud) return repositoryPromptsFrom({ prompts: cloudPrompts });
  return local && !readError ? repositoryPromptsFrom(resolved?.effective) : NO_REPOSITORY_PROMPTS;
}

function cloudTarget(value: string | undefined) {
  try { return cloudTargetForValue(value) ?? null; } catch { return null; }
}
