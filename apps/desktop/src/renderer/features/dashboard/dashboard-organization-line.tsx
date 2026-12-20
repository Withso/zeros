import { ArrowUpRight } from "lucide-react";
import type { OrganizationMember } from "../../platform/team-sharing";
import { initialsOf } from "../../shared/lib/initials";
import { Avatar, AvatarFallback, AvatarGroup, AvatarImage } from "../../shared/ui/primitives/avatar";
import { Button } from "../../shared/ui/primitives/button";
import { useOrganizationRoster } from "../../state/organization-roster";
import { useWorkspaceStore } from "../../state/workspace-store";
import { useAuth } from "../auth";
import type { OrganizationSummary } from "../team/control-plane";
import { OrganizationIcon } from "../team/organization-icon";
import {
  openOrganizationManagement,
  organizationDisplayName,
  organizationManagement,
  organizationSwitcherSessionActions,
} from "../team/organization-switcher";
import { isDeviceOrganizationEntry } from "../team/personal-organization";

const FACES = 4;

type LineOrganization = Pick<OrganizationSummary, "id" | "isPersonal" | "name" | "invitations">;

export function OrganizationLineView({
  organization,
  name,
  members,
  external,
  onManage,
  onOpenMembers,
}: {
  organization: LineOrganization;
  name: string;
  members: readonly OrganizationMember[] | null;
  external: boolean;
  onManage: () => void;
  onOpenMembers: () => void;
}) {
  const count = members?.length ?? 0;
  const countLabel = `${count} ${count === 1 ? "member" : "members"}`;
  return (
    <div className="ml-auto flex min-w-0 items-center gap-3" data-dashboard-organization="">
      <span className="text-fg1 flex min-w-0 items-center gap-1.5 text-xs leading-4.5 font-medium [&_svg]:text-fg3 [&_svg]:size-3.5 [&_svg]:shrink-0">
        <OrganizationIcon organization={organization} />
        <span className="min-w-0 truncate">{name}</span>
      </span>
      {count > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          className="text-fg3 shrink-0 gap-1.5 font-normal"
          aria-label={`${countLabel}. Open members`}
          onClick={onOpenMembers}
        >
          <AvatarGroup aria-hidden="true">
            {members!.slice(0, FACES).map((member) => (
              <Avatar key={member.id} size="xs">
                {member.avatarUrl && <AvatarImage src={member.avatarUrl} alt="" referrerPolicy="no-referrer" />}
                <AvatarFallback>{initialsOf(member.name)}</AvatarFallback>
              </Avatar>
            ))}
          </AvatarGroup>
          <span>{countLabel}</span>
        </Button>
      )}
      <Button type="button" variant="ghost" size="compact" className="text-fg2 shrink-0 font-normal" onClick={onManage}>
        Manage organization
        {external && <ArrowUpRight className="text-fg3" aria-hidden="true" />}
      </Button>
    </div>
  );
}

/** Home's organization line: an organization's name, member faces and the
 * switcher's Manage destination. The device entry (Local) shows nothing. */
export function DashboardOrganizationLine({
  organization,
  active,
}: {
  organization: OrganizationSummary | null;
  active: boolean;
}) {
  const { status } = useAuth();
  const shown =
    !!organization &&
    !isDeviceOrganizationEntry(organization) &&
    organizationSwitcherSessionActions(status, false).showManagement;
  const roster = useOrganizationRoster(shown ? organization.id : null, active);
  if (!shown) return null;
  const openSettings = () =>
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  return (
    <OrganizationLineView
      organization={organization}
      name={organizationDisplayName(organization)}
      members={roster}
      external={organizationManagement(organization) === "web"}
      onManage={() => openOrganizationManagement(organization, "general", openSettings)}
      onOpenMembers={() => openOrganizationManagement(organization, "members", openSettings)}
    />
  );
}
