import {
  isCloudWorkspacePageOwner,
  type OrganizationWorkspaceLink,
} from "@zeros/protocol/cloud-workspace-link";
import type { WorkspaceAddress } from "@zeros/protocol/local-orchestration";
import { isFeatureEnabled } from "../config/release-channel";
import { setActiveOrganizationSelection } from "../features/team/active-team";
import { cloudWorkspaceAccountAccess } from "../features/team/cloud-workspace-account-access";
import { ControlPlaneError } from "../features/team/control-plane";
import { getActiveCloudOrganizationIdSnapshot, getTeamStoreState } from "../features/team/team-store";
import { isPersonalCloudOrganization } from "../features/team/personal-cloud";
import { PERSONAL_ORGANIZATION_ID } from "../features/team/personal-organization";
import {
  cloudScopedId,
  cloudWorkspaceKey,
  type CloudWorkspaceTarget,
} from "../platform/bridge/cloud-workspace-key";
import type { CloudWorkspaceNavigationLink } from "../platform/local-links";
import { toast } from "../shared/ui/primitives/elements";
import { selectCloudChatWhenLoaded } from "../state/cloud-chat-link-selection";
import {
  canReadCloudWorkspace,
  cloudWorkspaceDocumentByNumber,
  getCloudWorkspaceRows,
  readCloudWorkspaceByNumber,
  refreshCloudWorkspace,
} from "../state/cloud-workspace-catalog";
import type { WorkspaceNavigationTarget } from "./prefetch-workspace-surface";

export type CloudNavigationLink = CloudWorkspaceNavigationLink | OrganizationWorkspaceLink;

const WORKSPACE_UNAVAILABLE = "You don't have access to that cloud workspace.";
const CHAT_UNAVAILABLE = "You don't have access to that chat.";
const FAILED = "Couldn't open that cloud workspace. Try again in a moment.";

/** Opens a cloud workspace link (or a chat in one) from the web workspace page
 * or a copied link: an exact read as the signed-in account (the control plane
 * answers only the creator), then the switcher's organization change and the
 * sidebar's open, without starting it. An archived workspace opens read-only.
 * An account without access sees an error. */
export async function navigateCloudWorkspaceLink(
  link: CloudNavigationLink,
  options: {
    openWorkspace: (workspace: WorkspaceNavigationTarget, open: { wake: false; chatId?: string }) => void;
    current: () => boolean;
    beforeCommit: () => void;
  },
): Promise<void> {
  const { current } = options;
  const session = link.kind === "cloud-workspace" ? link.chatId : link.kind === "chat" ? link.id : undefined;
  const unavailable = session ? CHAT_UNAVAILABLE : WORKSPACE_UNAVAILABLE;
  if (!isFeatureEnabled("cloud-workspaces")) {
    toast.info("Cloud workspaces aren't available in this version of Zeros.");
    return;
  }
  const me = getTeamStoreState().me;
  if (!me) {
    toast.error(FAILED);
    return;
  }
  // Only an organization in the switcher can become active. A numbered link
  // names it by its ID, which never changes.
  const organizations = me.organizations ?? me.teams ?? [];
  const organization = link.kind === "cloud-workspace"
    ? organizations.find((candidate) => candidate.id === link.organizationId)
    : isCloudWorkspacePageOwner(link.address.owner)
      ? organizations.find((candidate) =>
          (!candidate.isPersonal || isPersonalCloudOrganization(candidate.id, me)) && candidate.slug?.toLowerCase() === link.address.owner)
      : undefined;
  // The account's own Personal cloud opens under the Personal entry; any other Personal organization never opens.
  const personal = !!organization?.isPersonal && isPersonalCloudOrganization(organization.id, me);
  if (!organization || organization.isPersonal && !personal) {
    toast.error(unavailable);
    return;
  }
  const name = personal ? "Personal" : organization.name.trim() || "this organization";
  if (!cloudWorkspaceAccountAccess(me, organization.id)) {
    toast.error(`Cloud workspaces aren't available in ${name}.`);
    return;
  }
  let target: CloudWorkspaceTarget;
  try {
    target = link.kind === "cloud-workspace"
      ? { organizationId: link.organizationId, workspaceId: link.workspaceId }
      : await numberedTarget(organization.id, link.address);
  } catch (error) {
    if (!current()) return;
    if (error instanceof ControlPlaneError && (error.status === 404 || error.status === 403)) toast.error(unavailable);
    else if (error instanceof WrongOrganizationError) toast.error(unavailable);
    else toast.error(FAILED);
    return;
  }
  if (!current()) return;
  let doc;
  try {
    doc = await refreshCloudWorkspace(target, "link");
  } catch (error) {
    if (!current()) return;
    if (error instanceof ControlPlaneError && error.status === 404) toast.error(unavailable);
    else toast.error(FAILED);
    return;
  }
  if (!current()) return;
  if (!canReadCloudWorkspace(doc)) {
    toast.error(unavailable);
    return;
  }
  options.beforeCommit();
  try {
    setActiveOrganizationSelection(personal ? PERSONAL_ORGANIZATION_ID : organization.id, personal);
    if (getActiveCloudOrganizationIdSnapshot() !== organization.id) {
      toast.info(`Select ${name} to open this link.`);
      return;
    }
    const key = cloudWorkspaceKey(target);
    const chatId = session ? cloudScopedId(target, session) : undefined;
    // A link opens without starting the workspace (anyone can send one); the
    // first click or key inside it starts it, as for a restored tab.
    options.openWorkspace(
      getCloudWorkspaceRows().find((row) => row.path === key) ?? { path: key, repoRoot: key },
      { wake: false, ...(chatId ? { chatId } : {}) },
    );
    if (chatId) selectCloudChatWhenLoaded(key, chatId);
  } catch {
    toast.error(FAILED);
  }
}

class WrongOrganizationError extends Error {}

/** The loaded catalog answers first; otherwise the control plane resolves the
 * address for this account. */
async function numberedTarget(
  organizationId: string,
  address: WorkspaceAddress,
): Promise<CloudWorkspaceTarget> {
  const loaded = cloudWorkspaceDocumentByNumber(organizationId, address.number);
  if (loaded) return { organizationId, workspaceId: loaded.id };
  const doc = await readCloudWorkspaceByNumber(address);
  if (doc.organizationId !== organizationId || doc.number !== address.number)
    throw new WrongOrganizationError("Cloud workspace belongs to another organization");
  return { organizationId, workspaceId: doc.id };
}
