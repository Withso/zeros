// What "Add workspaces…" offers for a section: every workspace of the
// sidebar that isn't in it, also the ones its filters hide, in the order the
// person knows from the list, with the place each one leaves.

import type { Workspace } from "../platform/git";
import type { Project } from "../state/projects-store";
import { isOwnSectionId, sectionWorkspaceId, type OwnSectionId } from "../state/sidebar-sections";
import { buildSidebarSections, sidebarWorkspaceItems, type SidebarSection } from "./sidebar-workspace-model";
import { workspaceLabel } from "./workspace-tabs";

export interface AddWorkspaceRow {
  workspace: Workspace;
  project: Project;
  repository: string;
  /** The section it is in now, as the sidebar calls it. */
  place: string;
  /** A filter, the list's or the section's own, keeps it out of view after the move. */
  filtered: boolean;
}

/** Those nobody sorted yet come first; a pin is given up last. */
const rank = ({ id }: SidebarSection) => id === null || id === "mine" ? 0 : id === "following" ? 1 : isOwnSectionId(id) ? 2 : 3;

type SectionsArgs = Parameters<typeof buildSidebarSections>[0];

export function addWorkspaceRows({ target, workspaces, ownSections, build, repositoryName }: {
  target: OwnSectionId;
  /** Every workspace, before the filters. */
  workspaces: readonly Workspace[];
  ownSections: NonNullable<SectionsArgs["ownSections"]>;
  /** The sidebar's sections as they are now, but for `instead`. */
  build: (instead: Partial<SectionsArgs>) => readonly SidebarSection[];
  repositoryName: (project: Project) => string;
}): AddWorkspaceRow[] {
  // Children under a folded parent and rows of a hidden group are listed too.
  const everyRow = { pending: [], machines: [], hiddenGroups: [], expandedWorkspaceIds: new Set(workspaces.map(workspace => workspace.id)) };
  const sections = build({ ...everyRow, workspaces, repositoryIds: [],
    ownSections: ownSections.map(section => ({ ...section, view: section.view && { ...section.view, statuses: [], prStates: [], unreadOnly: false } })) });
  // With the filters on and all of them there already, its own filter counts as well.
  const moved = build({ ...everyRow, sectionOf: () => target });
  const rowsOf = (section: SidebarSection) => sidebarWorkspaceItems(section.entries).flatMap(item => item.kind === "workspace" ? [item] : []);
  const seen = new Set(moved.flatMap(rowsOf).map(item => item.workspace.id));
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
