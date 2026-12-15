import { useResolvedSettings } from "../../features/settings/use-settings";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../platform/git";
import { NO_REPOSITORY_PROMPTS, repositoryPromptsFrom, type RepositoryPrompts } from "./repository-prompt-text";

export { buildReviewRequest, withRepositoryInstructions, type RepositoryPrompts } from "./repository-prompt-text";

/** The workspace's resolved Local prompts, from the same keyed settings
 *  snapshot the PR row reads. Cloud repository settings carry no prompts yet. */
export function useRepositoryPrompts(workspace: Pick<Workspace, "path" | "repoRoot" | "organizationId"> | null, enabled = true): RepositoryPrompts {
  const local = !!workspace && !isCloudWorkspace(workspace.path);
  const { resolved, readError } = useResolvedSettings(
    workspace?.path, workspace?.repoRoot, enabled && local, workspace?.organizationId ?? undefined);
  return local && !readError ? repositoryPromptsFrom(resolved?.effective) : NO_REPOSITORY_PROMPTS;
}
