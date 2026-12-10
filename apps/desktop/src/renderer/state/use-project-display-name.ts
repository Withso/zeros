import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { projectDisplayName, projectGroupLookup } from "./project-identity";
import type { Project } from "./projects-store";
import { useOrganizationProjects } from "./use-organization-projects";

/** A cloud project's label names its repository as the sidebar header does. A
 * Local project keeps its own name, so two clones stay apart. */
export function useProjectDisplayName(project: Project | null | undefined): string | null {
  const { projects } = useOrganizationProjects();
  if (!project) return null;
  if (!isCloudWorkspace(project.repoRoot)) return project.name;
  return projectDisplayName(project, localWorkShowsEverywhere() ? projectGroupLookup(projects) : null);
}
