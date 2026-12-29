import { Button } from "../../shared/ui/primitives/button";
import { Switch } from "../../shared/ui/primitives/switch";
import { toast } from "../../shared/ui/primitives/elements";
import { SettingsGroup, SettingsRow } from "./settings-ui";
import { loadWorkspaceApiAccess, saveWorkspaceApiAccess, useWorkspaceApiAccess } from "./workspace-api-access";

/** Shown only for an organization that may use cloud workspaces; the device entry has none. The
 * control plane still refuses workspace API credentials and the local-commands policy for a
 * default organization (404), so its General omits both rows until the server admits them. */
export function showsWorkspaceApiAccess(organization: { isPersonal: boolean; workspaceCapabilities?: { cloud: boolean } } | null | undefined, cloudAccess: boolean): boolean {
  return cloudAccess && !!organization && !organization.isPersonal && organization.workspaceCapabilities?.cloud === true;
}

export function WorkspaceApiAccessSetting({ organizationId, surfaceActive }: { organizationId: string; surfaceActive: boolean }) {
  const { value, saving, failed } = useWorkspaceApiAccess(organizationId, surfaceActive);
  // Keep Retry below the clickable label, which can stretch across the row on success.
  return (
    <SettingsGroup>
      <SettingsRow label="Workspace API access" htmlFor="workspace-api-access"
        hint={failed ? (
          <>
            Couldn't load this setting.{" "}
            <Button variant="secondary" size="compact" aria-label="Retry workspace API access" disabled={!surfaceActive}
              onClick={() => { void loadWorkspaceApiAccess(organizationId).catch(() => {}); }}>Retry</Button>
          </>
        ) : "Agents in new cloud workspaces can use the Zeros API as you."}>
        <Switch id="workspace-api-access" aria-label="Workspace API access" checked={value ?? false} disabled={value === undefined || saving}
          onCheckedChange={enabled => { void saveWorkspaceApiAccess(organizationId, enabled).catch(() => { toast.error("Couldn't update workspace API access."); }); }} />
      </SettingsRow>
    </SettingsGroup>
  );
}
