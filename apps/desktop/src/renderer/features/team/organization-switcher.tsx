import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Building2,
  Check,
  ChevronDown,
  LogIn,
  LogOut,
  Plus,
  Settings,
  Sparkles,
  UserPlus,
  UserRound,
} from "lucide-react";
import { Badge } from "../../shared/ui/primitives/badge";
import { Button } from "../../shared/ui/primitives/button";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { shellOpenUrl } from "../../platform/app";
import { toast } from "../../shared/ui/primitives/elements";
import { isLocalDevelopment } from "../../platform/runtime";
import { useAuth, type AuthStatus } from "../auth";
import { setActiveOrganizationSelection } from "./active-team";
import { localWorkShowsEverywhere } from "./organization-capabilities";
import { OrganizationIcon, OrganizationTile } from "./organization-icon";
import { APP_BASE_URL, organizationDashboardUrl } from "./organization-links";
import { useActiveOrganization, useOrganizations } from "./team-store";
import { acknowledgeOrganizations, useFreshOrganizationIds } from "./organization-arrivals";
import type { OrganizationSummary } from "./control-plane";
import { organizationInvitationsOpen } from "./organization-summary";
import { canUpgradeToPro, openUpgradeToPro, organizationPlanLabel } from "./organization-plan";
import { requestUserSettingsSection } from "../settings/settings-navigation";
import {
  desktopOrganizationChoices,
  isDeviceOrganizationEntry,
  PERSONAL_ORGANIZATION,
} from "./personal-organization";

function openDashboard(
  options: Parameters<typeof organizationDashboardUrl>[1],
) {
  void shellOpenUrl(organizationDashboardUrl(APP_BASE_URL, options));
}

export function organizationSwitcherSessionActions(
  authStatus: AuthStatus,
  canCreateOrganization: boolean,
  localDevelopment = isLocalDevelopment(),
): {
  showManagement: boolean;
  showCreateOrganization: boolean;
  sessionAction: "sign-in" | "log-out" | null;
} {
  if (localDevelopment) return {
    showManagement: false,
    showCreateOrganization: false,
    sessionAction: null,
  };
  return authStatus === "authenticated"
    ? {
        showManagement: true,
        showCreateOrganization: canCreateOrganization,
        sessionAction: "log-out",
      }
    : {
        showManagement: false,
        showCreateOrganization: false,
        sessionAction: authStatus === "unauthenticated" ? "sign-in" : null,
      };
}

/** Device-local Personal is presented as "Local": its workspaces and chats
 * live on this machine. The selection id and model name stay unchanged. */
export const LOCAL_ORGANIZATION_LABEL = "Local";

/** The device entry is "Local", or with unified-workspaces the person's
 * name, else "Personal". Every organization, a default one included, shows
 * its own name, which its owner can change. */
export function organizationDisplayName(
  organization: Pick<OrganizationSummary, "id" | "isPersonal" | "name">,
  personalName?: string | null,
): string {
  if (organization.isPersonal && (isDeviceOrganizationEntry(organization) || !localWorkShowsEverywhere()))
    return localWorkShowsEverywhere() ? personalName?.trim() || "Personal" : LOCAL_ORGANIZATION_LABEL;
  return organization.name.trim() || (organization.isPersonal ? personalName?.trim() || "Personal" : "Organization");
}

/** Where "Manage" leads: the account for the device entry; Settings for an
 * organization whose members are listed there (it takes no invitations yet,
 * D58, and the web dashboard does not show it); the web dashboard otherwise. */
export function organizationManagement(
  organization: Pick<OrganizationSummary, "id" | "isPersonal" | "invitations"> | null | undefined,
): "account" | "settings" | "web" {
  if (!organization || isDeviceOrganizationEntry(organization)) return "account";
  return organizationInvitationsOpen(organization) ? "web" : "settings";
}

/** Opens where an organization is managed, as the switcher's Manage item
 * does: its Members in Settings, or the web dashboard's `section`. */
export function openOrganizationManagement(
  organization: Pick<OrganizationSummary, "id" | "isPersonal" | "invitations"> | null | undefined,
  section: "general" | "members",
  openSettings: (() => void) | undefined,
): void {
  const manage = organizationManagement(organization);
  if (manage === "settings") {
    requestUserSettingsSection("org-members");
    openSettings?.();
  } else if (manage === "web" && organization) {
    openDashboard({ organizationId: organization.id, section });
  } else {
    openDashboard({ section: "profile" });
  }
}

export function OrganizationSwitcher({
  onOpenSettings,
  onOrganizationChanged,
  variant = "row",
  triggerClassName,
  triggerRef,
}: {
  onOpenSettings?: () => void;
  /** After a choice, also of the organization already active. */
  onOrganizationChanged?: (organization: OrganizationSummary) => void;
  /** row: Settings' 32px nav row. rail: the icon rail's 24px tile; Settings
   * and Log out live on their own rail items there. action: a button that
   * says "Switch organization", for a page this organization can't show. */
  variant?: "row" | "rail" | "action";
  triggerClassName?: string;
  /** The row variant's button. */
  triggerRef?: React.Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  const {
    organizations: availableOrganizations,
    me,
    status: organizationStatus,
    reload,
  } = useOrganizations();
  const selected = useActiveOrganization();
  const {
    email,
    status: authStatus,
    storedUser,
    startBrowserSignIn,
    signOut,
    accounts = [],
    refreshAccounts,
    switchAccount,
    cancelPendingOAuth,
  } = useAuth();
  const sessionActions = organizationSwitcherSessionActions(
    authStatus,
    me?.capabilities?.createOrganization === true,
  );
  const showMemberships = sessionActions.showManagement || !!storedUser;
  const multipleAccounts = sessionActions.showManagement;
  const otherAccounts = multipleAccounts
    ? accounts.filter((account) => !account.active)
    : [];
  const addAccount = async () => {
    const result = await startBrowserSignIn({ addAccount: true });
    if (!result.ok) {
      toast.error(result.error ?? "Couldn't start sign-in.");
      return;
    }
    toast.info("Continue in your browser to add an account.", {
      action: { label: "Cancel", onClick: cancelPendingOAuth },
    });
  };
  const active = showMemberships
    ? selected
    : PERSONAL_ORGANIZATION;
  const organizations = showMemberships
    ? availableOrganizations
    : desktopOrganizationChoices(null);
  const personalName = me?.user.displayName;
  const userId = showMemberships ? me?.user.id : null;
  const fresh = useFreshOrganizationIds(userId);
  const isNew = (id: string) => id !== active?.id && fresh.includes(id);
  const manage = organizationManagement(active);
  const plan = showMemberships ? organizationPlanLabel(active) : null;
  const label = active
    ? organizationDisplayName(active, personalName)
    : organizationStatus === "loading"
      ? "Loading…"
      : organizationDisplayName(PERSONAL_ORGANIZATION, personalName);

  // Keep Escape deterministic when another Radix layer is completing its exit.
  // The switcher has no nested menus, so the visible root is always the target.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  return (
    <DropdownMenu open={open} onOpenChange={(next) => {
      setOpen(next);
      // Seen once in the open list, a new organization stops being New.
      if (!next) acknowledgeOrganizations(userId, fresh);
      // New memberships can arrive after sign-in from another device or Dev
      // provisioning. Open immediately with the account's retained snapshot;
      // the shared store deduplicates refreshes and fences account changes.
      if (next && showMemberships) void reload();
      if (next && multipleAccounts) void refreshAccounts();
    }}>
      {variant === "rail" ? (
        <Tooltip label={label} side="right" sideOffset={8} disabled={open}>
          <DropdownMenuTrigger asChild>
            <IconButton label="Switch organization" size="standard" className={triggerClassName} data-rail-organization="">
              <OrganizationTile organization={active} name={label} />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
      ) : variant === "action" ? (
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" className={triggerClassName}>
            <Building2 strokeWidth={1.5} />
            Switch organization
          </Button>
        </DropdownMenuTrigger>
      ) : (
        // A 32px nav row on the same icon column as the rows below it; a long
        // organization name truncates while the icon and the trailing chevron
        // stay whole.
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="ghost"
            className="text-fg1 hover:bg-(--surface-hover) data-[state=open]:bg-(--surface-hover) [&_svg]:text-fg3 h-8 w-fit max-w-full min-w-0 self-start justify-start gap-2 rounded-md border-0 px-2 py-0 text-xs leading-4.5 font-medium [&_svg]:size-3.5 [&_svg]:shrink-0"
            aria-label="Switch organization"
          >
            <OrganizationIcon organization={active} />
            <span className="min-w-0 truncate text-left">{label}</span>
            <ChevronDown className="size-3!" strokeWidth={1.5} />
          </Button>
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align={variant === "action" ? "center" : "start"}
        className="w-64"
        {...(variant === "rail" ? { side: "right" as const, sideOffset: 8 } : {})}
      >
        <DropdownMenuLabel className="text-fg3 flex items-center gap-2 font-normal">
          <span className="min-w-0 flex-1 truncate">{email ?? "Organizations"}</span>
          {plan && <span className="shrink-0" aria-label={`Plan: ${plan}`}>{plan}</span>}
        </DropdownMenuLabel>
        {/* Nine 28px rows, then the organizations scroll on their own so
            the account and Settings items stay in view. */}
        <div data-organization-rows="" className="max-h-63 overflow-y-auto overscroll-contain">
          {organizations.map((organization) => (
            <DropdownMenuItem
              key={organization.id}
              className="gap-2"
              aria-current={organization.id === active?.id ? "true" : undefined}
              aria-description={isNew(organization.id) ? "New" : undefined}
              onSelect={() => {
                acknowledgeOrganizations(userId, [organization.id]);
                setActiveOrganizationSelection(
                  organization.id,
                  organization.isPersonal,
                );
                onOrganizationChanged?.(organization);
              }}
            >
              <OrganizationIcon organization={organization} />
              <span className="min-w-0 flex-1 truncate">
                {organizationDisplayName(organization, personalName)}
              </span>
              {isNew(organization.id) && <Badge variant="info" aria-hidden="true">New</Badge>}
              {organization.id === active?.id && <Check aria-hidden="true" />}
            </DropdownMenuItem>
          ))}
        </div>
        {sessionActions.showManagement && (
          <>
            <DropdownMenuSeparator />
            {sessionActions.showCreateOrganization && (
              <DropdownMenuItem
                onSelect={() =>
                  openDashboard({ action: "create-organization" })
                }
              >
                <Plus />
                <span>Create organization</span>
                <ArrowUpRight className="text-fg3 ml-auto" />
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() => openOrganizationManagement(active, "general", onOpenSettings)}
            >
              <Building2 />
              <span>
                {manage === "account" ? "Manage account" : "Manage organization"}
              </span>
              {manage !== "settings" && <ArrowUpRight className="text-fg3 ml-auto" />}
            </DropdownMenuItem>
            {canUpgradeToPro(active) && (
              <DropdownMenuItem onSelect={() => openUpgradeToPro(active.id)}>
                <Sparkles />
                <span>Upgrade to Pro</span>
                <ArrowUpRight className="text-fg3 ml-auto" />
              </DropdownMenuItem>
            )}
            {multipleAccounts && (
              <>
                <DropdownMenuSeparator />
                {otherAccounts.length > 0 && (
                  <DropdownMenuLabel className="text-fg3 font-normal">
                    Switch account
                  </DropdownMenuLabel>
                )}
                {otherAccounts.map((account) => (
                  <DropdownMenuItem
                    key={account.accountId}
                    className="gap-2"
                    onSelect={() => {
                      void switchAccount(account.accountId);
                    }}
                  >
                    <UserRound />
                    <span className="min-w-0 flex-1 truncate">{account.email}</span>
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem onSelect={() => void addAccount()}>
                  <UserPlus />
                  <span>Add account</span>
                </DropdownMenuItem>
              </>
            )}
          </>
        )}
        {variant === "row" && (
          <>
            <DropdownMenuSeparator />
            {onOpenSettings && (
              <DropdownMenuItem onSelect={onOpenSettings}>
                <Settings />
                <span>Settings</span>
              </DropdownMenuItem>
            )}
            {sessionActions.sessionAction === "log-out" ? (
              <DropdownMenuItem onSelect={() => void signOut()}>
                <LogOut />
                <span>Log out</span>
              </DropdownMenuItem>
            ) : sessionActions.sessionAction === "sign-in" ? (
              <DropdownMenuItem onSelect={() => void startBrowserSignIn()}>
                <LogIn />
                <span>Sign in</span>
              </DropdownMenuItem>
            ) : null}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
