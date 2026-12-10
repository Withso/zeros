import { useProjects } from "./use-projects";
import { getActiveOrganizationIdSnapshot, useActiveOrganization } from "../features/team/team-store";
import { filterProjectsForOrganization } from "../features/team/organization-capabilities";
import type { Project } from "./projects-store";
import type { OrganizationSummary } from "../features/team/control-plane";

// One shared result per input, so per-row consumers reuse one array and the
// joins cached on it.
let shared: { projects: Project[]; organization: OrganizationSummary | null; confirmedId: string | null; visible: Project[] } | null = null;
function visibleProjects(projects: Project[], organization: OrganizationSummary | null, confirmedId: string | null): Project[] {
  if (shared?.projects !== projects || shared.organization !== organization || shared.confirmedId !== confirmedId)
    shared = { projects, organization, confirmedId, visible: filterProjectsForOrganization(projects, organization, confirmedId) };
  return shared.visible;
}

/** Navigation catalogs are owner-scoped; runtime reconciliation and folder
 * lookup can still use useProjects' complete collection. */
export function useOrganizationProjects() {
  const { projects, refresh } = useProjects();
  const organization = useActiveOrganization();
  const confirmedId = getActiveOrganizationIdSnapshot();
  return { projects: visibleProjects(projects, organization, confirmedId), refresh };
}
