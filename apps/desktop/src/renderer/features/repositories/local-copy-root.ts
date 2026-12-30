import { useMemo } from "react";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { parseRemote } from "../../shell/pr/github-url";
import { useProjects } from "../../state/use-projects";

/** This Mac's folder of the same GitHub repository, whose run actions can be copied. */
export function useLocalCopyRoot(repository: string | undefined): string | undefined {
  const { projects } = useProjects();
  return useMemo(() => {
    if (!repository) return undefined;
    const wanted = repository.toLowerCase();
    return projects.find((project) => {
      if (isCloudWorkspace(project.repoRoot)) return false;
      const remote = parseRemote(project.originUrl);
      return !!remote && `${remote.owner}/${remote.repo}`.toLowerCase() === wanted;
    })?.repoRoot;
  }, [projects, repository]);
}
