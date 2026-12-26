// What "Add workspaces…" offers for a section: every workspace of the
// sidebar that isn't in it, also the ones its filters hide, in the order the
// person knows from the list, with the place each one leaves.

import type { Workspace } from "../platform/git";
import type { Project } from "../state/projects-store";
import { isOwnSectionId, sectionWorkspaceId, type OwnSectionId } from "../state/sidebar-sections";
import { sidebarWorkspaceItems, type SidebarSection } from "./sidebar-workspace-model";
import { workspaceLabel } from "./workspace-tabs";

export interface AddWorkspaceRow {
  workspace: Workspace;
  project: Project;
  repository: string;
  /** The section it is in now, as the sidebar calls it. */
  place: string;
  /** The sidebar's filters keep it out of view, also after the move. */
  filtered: boolean;
}

/** Those nobody sorted yet come first; a pin is given up last. */
const rank = ({ id }: SidebarSection) => id === null || id === "mine" ? 0 : id === "following" ? 1 : isOwnSectionId(id) ? 2 : 3;

export function addWorkspaceRows({ target, sections, listed, repositoryName }: {
  target: OwnSectionId;
  /** Every section, built without filters and with each child workspace listed. */
  sections: readonly SidebarSection[];
  /** The same with the sidebar's filters on. */
  listed: readonly SidebarSection[];
  repositoryName: (project: Project) => string;
}): AddWorkspaceRow[] {
  const rowsOf = (section: SidebarSection) => sidebarWorkspaceItems(section.entries).flatMap(item => item.kind === "workspace" ? [item] : []);
  const seen = new Set(listed.flatMap(rowsOf).map(item => item.workspace.id));
  return sections
    .filter(section => section.id !== target)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap(section => rowsOf(section)
      .filter(({ workspace }) => sectionWorkspaceId(workspace) !== null)
      .map(({ workspace, project }) => ({ workspace, project, repository: repositoryName(project), place: section.label, filtered: !seen.has(workspace.id) })));
}

/** Search finds a workspace by its name and by its repository's. */
export function addWorkspaceMatches({ workspace, repository }: AddWorkspaceRow, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/);
  const text = `${workspaceLabel(workspace)} ${repository}`.toLowerCase();
  return words.every(word => text.includes(word));
}
