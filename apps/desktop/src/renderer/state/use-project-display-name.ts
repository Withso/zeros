import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { projectDisplayName, projectGroupLookup } from "./project-identity";
import type { Project } from "./projects-store";
import { useProjects } from "./use-projects";

/** The name the sidebar header gives `project`'s repository. */
export function useProjectDisplayName(project: Project | null | undefined): string | null {
  const { projects } = useProjects();
  if (!project) return null;
  return projectDisplayName(project, localWorkShowsEverywhere() ? projectGroupLookup(projects) : null);
}
