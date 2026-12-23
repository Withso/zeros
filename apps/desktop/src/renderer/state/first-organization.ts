import { accountCloudOrganizations } from "../features/team/cloud-owner";
import { endUnchosenOrganization, getActiveOrganizationIdSnapshot, getTeamStoreState, organizationUnchosen, subscribeOrganizationSnapshots } from "../features/team/team-store";
import { setActiveOrganizationSelection, subscribeActiveTeam } from "../features/team/active-team";
import { canReadCloudWorkspace, cloudWorkspacesListed, getCloudWorkspaceDocuments, subscribeCloudWorkspacesListed } from "./cloud-workspace-catalog";
import { hasLocalProjects } from "./projects-store";
import { selectActiveFolder, useWorkspaceStore } from "./store";

/** At an account's first sign-in on this computer nobody has chosen an organization yet. Its default one stays when the
 * person has a workspace there or a project on this computer. Otherwise the organization with their own workspace that
 * changed last opens, once and never after they did something themselves. Whoever has work sees Home with it first. Home
 * waits for all this, until every list was read or one failed. */
export function watchFirstOrganization(): () => void {
  let stop: (() => void) | null = null;
  const look = () => {
    if (!organizationUnchosen()) { finish(); return; }
    if (!stop) {
      // Typing anywhere. Clicks don't count: the first one only brings the window back from the browser's sign-in.
      document.addEventListener("input", finish, { capture: true });
      const offs = [subscribeActiveTeam(look), subscribeCloudWorkspacesListed(look), useWorkspaceStore.subscribe(look)];
      stop = () => { document.removeEventListener("input", finish, { capture: true }); for (const off of offs) off(); };
    }
    const { me } = getTeamStoreState(), state = useWorkspaceStore.getState(), shown = getActiveOrganizationIdSnapshot();
    const elsewhere = state.activePage !== "workspace" && state.activePage !== "dashboard" || selectActiveFolder(state) !== null;
    if (!me || elsewhere || hasLocalProjects()) { finish(); return; }
    const own = getCloudWorkspaceDocuments().filter(doc => canReadCloudWorkspace(doc) && doc.status !== "archived" &&
      (doc.ownerUserId === undefined ? doc.createdBy : doc.ownerUserId) === me.user.id);
    const organizations = accountCloudOrganizations(me), here = own.some(doc => doc.organizationId === shown);
    if (!here && !organizations.every(organization => cloudWorkspacesListed(organization.id))) return;
    const latest = own.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
    const next = here ? undefined : organizations.find(organization => organization.id === latest?.organizationId);
    stop?.(); stop = null;
    // Whoever has work sees Home, as after a switch by hand. First, because the next line ends the wait.
    if (here || next) state.dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" });
    if (next) setActiveOrganizationSelection(next.id, next.isPersonal);
    endUnchosenOrganization();
  };
  const finish = () => { stop?.(); stop = null; endUnchosenOrganization(); };
  const off = subscribeOrganizationSnapshots(look);
  look();
  return () => { off(); stop?.(); stop = null; };
}
